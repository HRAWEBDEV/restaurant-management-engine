import { and, eq, ne } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { webhookDeliveries } from "../../db/schemas/webhookDeliveries";
import type { DomainEventType } from "../eventTypes";
import { EventLogger } from "../../services/eventLoggerService";
import {
  WebhooksService,
  maxWebhookDeliveryAttempts,
} from "../../services/webhooksService";
import { verifyWebhookPayloadSignature } from "../../utils/webhookSecrets";
import { WebhookDeliveryWorker } from "../webhookDeliveryWorker";

type Tenant = Awaited<ReturnType<typeof createTenant>>;

type CapturedRequest = {
  url: string;
  body: string;
  signature: string;
};

type TransportOutcome = { ok: boolean; status: number | null };

function stubTransport(outcome: () => TransportOutcome | Promise<TransportOutcome>) {
  const requests: CapturedRequest[] = [];
  const transport = async (
    url: string,
    body: string,
    signature: string,
  ): Promise<TransportOutcome> => {
    requests.push({ url, body, signature });
    return outcome();
  };

  return { requests, transport };
}

type ArrangedSubscription = {
  tenant: Tenant;
  subscriptionId: string;
  secret: string;
};

async function arrangeSubscription(props: {
  url?: string;
  eventTypes?: DomainEventType[];
} = {}): Promise<ArrangedSubscription> {
  const tenant = await createTenant(testDb);
  const { subscription, secret } =
    await new WebhooksService(testDb).createWebhookSubscription({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      url: props.url ?? "http://hooks.example.test/target",
      eventTypes: props.eventTypes ?? [],
    });

  if (!subscription || !secret) {
    throw new Error("subscription was not created");
  }

  return { tenant, subscriptionId: subscription.id, secret };
}

async function recordEvent(
  tenant: Tenant,
  type: DomainEventType = "catalog.category.created",
) {
  return new EventLogger(testDb).record({
    organizationId: tenant.organization.id,
    workspaceId: tenant.workspace.id,
    type,
    payload: { categoryId: "cat-1" },
    actorUserId: tenant.user.id,
  });
}

async function getDeliveryRow(subscriptionId: string) {
  const [row] = await testDb
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.subscriptionId, subscriptionId));
  return row ?? null;
}

/** Makes every pending row due now, so consecutive ticks run back-to-back. */
async function forceDue(subscriptionId: string) {
  await testDb
    .update(webhookDeliveries)
    .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
    .where(eq(webhookDeliveries.subscriptionId, subscriptionId));
}

/**
 * The claim is global by design (one worker serves every subscription), so a
 * tick would also process pending rows other test files left behind. This
 * suite runs against the shared test database, so push every foreign
 * pending row an hour out — none of those files assert on next_attempt_at
 * — keeping each tick deterministic.
 */
async function quarantineForeignPendingRows(ownSubscriptionId: string) {
  await testDb
    .update(webhookDeliveries)
    .set({ nextAttemptAt: new Date(Date.now() + 3_600_000) })
    .where(
      and(
        eq(webhookDeliveries.status, "pending"),
        ne(webhookDeliveries.subscriptionId, ownSubscriptionId),
      ),
    );
}

describe("WebhookDeliveryWorker.tick", () => {
  it("POSTs the signed envelope and marks the row delivered", async () => {
    const { tenant, subscriptionId, secret } = await arrangeSubscription();
    const event = await recordEvent(tenant);
    await new WebhooksService(testDb).enqueueDeliveriesForEvent(event);
    await quarantineForeignPendingRows(subscriptionId);

    const { requests, transport } = stubTransport(() => ({
      ok: true,
      status: 200,
    }));
    const worker = new WebhookDeliveryWorker(transport);

    const processed = await worker.tick();

    expect(processed).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("http://hooks.example.test/target");
    expect(JSON.parse(requests[0]?.body ?? "{}")).toMatchObject({
      id: event.seq,
      type: event.type,
      workspaceId: tenant.workspace.id,
      payload: { categoryId: "cat-1" },
    });
    expect(
      verifyWebhookPayloadSignature(
        secret,
        requests[0]?.body ?? "",
        requests[0]?.signature ?? "",
      ),
    ).toBe(true);

    const row = await getDeliveryRow(subscriptionId);
    expect(row).toMatchObject({
      status: "delivered",
      attempts: 1,
      lastResponseCode: 200,
    });
    expect(row?.deliveredAt).toBeInstanceOf(Date);
  });

  it("retries on the backoff schedule and dead-letters after 5 attempts", async () => {
    const { tenant, subscriptionId } = await arrangeSubscription();
    const event = await recordEvent(tenant);
    await new WebhooksService(testDb).enqueueDeliveriesForEvent(event);
    await quarantineForeignPendingRows(subscriptionId);

    const { requests, transport } = stubTransport(() => ({
      ok: false,
      status: 500,
    }));
    const worker = new WebhookDeliveryWorker(transport);

    await worker.tick();
    const afterFirst = await getDeliveryRow(subscriptionId);
    expect(afterFirst).toMatchObject({
      status: "pending",
      attempts: 1,
      lastResponseCode: 500,
    });
    const firstRetryDelay =
      (afterFirst?.nextAttemptAt.getTime() ?? 0) - Date.now();
    expect(firstRetryDelay).toBeGreaterThan(60_000 - 5_000);
    expect(firstRetryDelay).toBeLessThan(60_000 + 5_000);

    // Not-due rows are skipped without another request.
    const skipped = await worker.tick();
    expect(skipped).toBe(0);

    for (let attempt = 2; attempt <= maxWebhookDeliveryAttempts; attempt += 1) {
      await forceDue(subscriptionId);
      await worker.tick();
    }

    const deadLettered = await getDeliveryRow(subscriptionId);
    expect(deadLettered).toMatchObject({
      status: "dead_letter",
      attempts: maxWebhookDeliveryAttempts,
    });
    expect(requests).toHaveLength(maxWebhookDeliveryAttempts);
  });

  it("re-delivers a reset row on the next tick", async () => {
    const { tenant, subscriptionId } = await arrangeSubscription();
    const event = await recordEvent(tenant);
    const service = new WebhooksService(testDb);
    await service.enqueueDeliveriesForEvent(event);
    await quarantineForeignPendingRows(subscriptionId);

    const { requests, transport } = stubTransport(() => ({
      ok: true,
      status: 200,
    }));
    const worker = new WebhookDeliveryWorker(transport);
    await worker.tick();
    expect(requests).toHaveLength(1);

    await service.redeliverWebhookDelivery({
      subscriptionId,
      deliveryId: (await getDeliveryRow(subscriptionId))?.id ?? "",
      workspaceId: tenant.workspace.id,
    });
    await worker.tick();

    const row = await getDeliveryRow(subscriptionId);
    expect(row).toMatchObject({ status: "delivered", attempts: 1 });
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1]?.body ?? "{}")).toMatchObject({
      id: event.seq,
    });
  });
});
