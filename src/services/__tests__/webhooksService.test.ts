import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { webhookDeliveries } from "../../db/schemas/webhookDeliveries";
import { webhookSubscriptions } from "../../db/schemas/webhookSubscriptions";
import { EventLogger } from "../eventLoggerService";
import { WebhooksService } from "../webhooksService";

const webhooksService = new WebhooksService(testDb);

describe("WebhooksService.createWebhookSubscription", () => {
  it("returns the plaintext secret once and stores only its ciphertext", async () => {
    const tenant = await createTenant(testDb);

    const { subscription, secret } =
      await webhooksService.createWebhookSubscription({
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        url: "https://example.com/hook",
        eventTypes: [],
      });

    if (!subscription || !secret) {
      throw new Error("subscription was not created");
    }

    expect(secret).toMatch(/^whsec_/);
    expect("secretEncrypted" in subscription).toBe(false);

    const [row] = await testDb
      .select()
      .from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.id, subscription.id));
    expect(row?.secretEncrypted).toBeDefined();
    expect(row?.secretEncrypted).not.toContain(secret);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.workspaceId, tenant.workspace.id),
          eq(activityLogs.entityId, subscription.id),
        ),
      );
    expect(logs.map((log) => log.action)).toEqual(["created"]);
  });
});

describe("WebhooksService.enqueueDeliveriesForEvent", () => {
  it("enqueues one row per matching active subscription, idempotently", async () => {
    const tenant = await createTenant(testDb);
    const all = await webhooksService.createWebhookSubscription({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      url: "https://example.com/all",
      eventTypes: [],
    });
    const filtered = await webhooksService.createWebhookSubscription({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      url: "https://example.com/filtered",
      eventTypes: ["catalog.category.updated"],
    });
    await webhooksService.createWebhookSubscription({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      url: "https://example.com/inactive",
      eventTypes: [],
      isActive: false,
    });
    if (!all.subscription || !filtered.subscription) {
      throw new Error("subscriptions were not created");
    }

    const event = await new EventLogger(testDb).record({
      organizationId: tenant.organization.id,
      workspaceId: tenant.workspace.id,
      type: "catalog.category.updated",
      payload: { categoryId: "cat" },
      actorUserId: tenant.user.id,
    });

    const first = await webhooksService.enqueueDeliveriesForEvent(event);
    const second = await webhooksService.enqueueDeliveriesForEvent(event);

    expect(first).toBe(2);
    expect(second).toBe(0);

    const rows = await testDb
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.eventSeq, event.seq));
    expect(rows).toHaveLength(2);
    expect(
      rows.every((row) => row.status === "pending" && row.attempts === 0),
    ).toBe(true);
    expect(
      new Set(rows.map((row) => row.subscriptionId)),
    ).toEqual(
      new Set([all.subscription.id, filtered.subscription.id]),
    );
  });

  it("skips subscriptions whose event type filter does not match", async () => {
    const tenant = await createTenant(testDb);
    const { subscription } =
      await webhooksService.createWebhookSubscription({
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        url: "https://example.com/filtered",
        eventTypes: ["catalog.category.created"],
      });
    if (!subscription) {
      throw new Error("subscription was not created");
    }

    const event = await new EventLogger(testDb).record({
      organizationId: tenant.organization.id,
      workspaceId: tenant.workspace.id,
      type: "catalog.tax_class.updated",
      payload: { taxClassId: "tax" },
      actorUserId: tenant.user.id,
    });

    expect(await webhooksService.enqueueDeliveriesForEvent(event)).toBe(0);
  });
});

describe("WebhooksService.getWebhookDeliveries", () => {
  it("lists newest event first and paginates with the before cursor", async () => {
    const tenant = await createTenant(testDb);
    const { subscription } = await webhooksService.createWebhookSubscription({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      url: "https://example.com/hook",
      eventTypes: [],
    });
    if (!subscription) {
      throw new Error("subscription was not created");
    }

    const logger = new EventLogger(testDb);
    const seqs: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const event = await logger.record({
        organizationId: tenant.organization.id,
        workspaceId: tenant.workspace.id,
        type: "catalog.category.created",
        payload: { categoryId: `cat-${index}` },
        actorUserId: tenant.user.id,
      });
      seqs.push(event.seq);
      await webhooksService.enqueueDeliveriesForEvent(event);
    }

    const { deliveries } = await webhooksService.getWebhookDeliveries({
      subscriptionId: subscription.id,
      workspaceId: tenant.workspace.id,
    });
    expect(deliveries.map((delivery) => delivery.eventSeq)).toEqual([
      ...seqs,
    ].reverse());
    expect(deliveries[0]?.eventType).toBe("catalog.category.created");

    const { deliveries: nextPage } = await webhooksService.getWebhookDeliveries({
      subscriptionId: subscription.id,
      workspaceId: tenant.workspace.id,
      before: seqs[2],
    });
    expect(nextPage.map((delivery) => delivery.eventSeq)).toEqual([
      ...seqs.slice(0, 2),
    ].reverse());
  });

  it("returns nothing for a subscription of another workspace", async () => {
    const tenant = await createTenant(testDb);
    const foreign = await createTenant(testDb);
    const { subscription } = await webhooksService.createWebhookSubscription({
      workspaceId: foreign.workspace.id,
      userId: foreign.user.id,
      url: "https://example.com/hook",
      eventTypes: [],
    });
    if (!subscription) {
      throw new Error("subscription was not created");
    }

    const { deliveries } = await webhooksService.getWebhookDeliveries({
      subscriptionId: subscription.id,
      workspaceId: tenant.workspace.id,
    });

    expect(deliveries).toHaveLength(0);
  });
});

describe("WebhooksService.redeliverWebhookDelivery", () => {
  it("resets a dead-lettered row and leaves pending rows untouched", async () => {
    const tenant = await createTenant(testDb);
    const { subscription } = await webhooksService.createWebhookSubscription({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      url: "https://example.com/hook",
      eventTypes: [],
    });
    if (!subscription) {
      throw new Error("subscription was not created");
    }

    const event = await new EventLogger(testDb).record({
      organizationId: tenant.organization.id,
      workspaceId: tenant.workspace.id,
      type: "catalog.category.created",
      payload: { categoryId: "cat" },
      actorUserId: tenant.user.id,
    });
    const [deadLetter] = await testDb
      .insert(webhookDeliveries)
      .values({
        subscriptionId: subscription.id,
        eventSeq: event.seq,
        status: "dead_letter",
        attempts: 5,
      })
      .returning();
    if (!deadLetter) {
      throw new Error("delivery row was not inserted");
    }

    const { delivery: reset } = await webhooksService.redeliverWebhookDelivery({
      subscriptionId: subscription.id,
      deliveryId: deadLetter.id,
      workspaceId: tenant.workspace.id,
    });
    expect(reset).toMatchObject({ status: "pending", attempts: 0 });

    const { delivery: untouched } =
      await webhooksService.redeliverWebhookDelivery({
        subscriptionId: subscription.id,
        deliveryId: deadLetter.id,
        workspaceId: tenant.workspace.id,
      });
    expect(untouched).toMatchObject({ id: deadLetter.id, attempts: 0 });
  });

  it("returns null for a foreign workspace or unknown delivery", async () => {
    const tenant = await createTenant(testDb);
    const { subscription } = await webhooksService.createWebhookSubscription({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      url: "https://example.com/hook",
      eventTypes: [],
    });
    if (!subscription) {
      throw new Error("subscription was not created");
    }

    const { delivery: unknownDelivery } =
      await webhooksService.redeliverWebhookDelivery({
        subscriptionId: subscription.id,
        deliveryId: "00000000-0000-4000-8000-0000000000dd",
        workspaceId: tenant.workspace.id,
      });
    expect(unknownDelivery).toBeNull();

    const { delivery: foreignSubscription } =
      await webhooksService.redeliverWebhookDelivery({
        subscriptionId: "00000000-0000-4000-8000-0000000000ee",
        deliveryId: "00000000-0000-4000-8000-0000000000dd",
        workspaceId: tenant.workspace.id,
      });
    expect(foreignSubscription).toBeNull();
  });
});
