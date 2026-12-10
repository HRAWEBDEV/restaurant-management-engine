import { and, eq, ne } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../../../db/__tests__/helpers/db";
import { createTenantWithSession } from "../../../../db/__tests__/helpers/factories";
import { webhookDeliveries } from "../../../../db/schemas/webhookDeliveries";
import {
  registerChannelSubscribers,
  unregisterChannelSubscribers,
} from "../../../../events/channels";
import { triggerWebhookDeliveryWorker } from "../../../../events/webhookDeliveryWorker";
import {
  countSseWorkspaceClients,
  resetSseRegistry,
} from "../../../../events/sseRegistry";
import { verifyWebhookPayloadSignature } from "../../../../utils/webhookSecrets";
import {
  app,
  jsonBody,
  jsonHeaders,
  pollUntil,
  readStreamUntil,
  startWebhookReceiver,
  tenantHeaders,
} from "./helpers";

/**
 * Journey 5 — the live wire. Events committed by catalog mutations stream
 * to an SSE subscriber with backlog replay, and a webhook subscription
 * receives the same events as signed HTTP deliveries against a real local
 * receiver. The redelivery path and subscription lifecycle close the loop.
 */

const BASE = "/api/v1/workspace/events";
const WEBHOOKS = "/api/v1/workspace/webhooks";

/**
 * The delivery worker's claim is global: push every foreign pending row an
 * hour out so the post-commit trigger only processes this journey's rows.
 */
async function quarantineForeignPendingWebhookRows(
  ownSubscriptionId: string,
) {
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

/** Creates a category through the api (emits catalog.category.created). */
async function createCategory(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
) {
  const response = await app.request("/api/v1/workspace/catalog/categories", {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name }),
  });
  if (response.status !== 201) {
    throw new Error(`category creation failed with status ${response.status}`);
  }
  return jsonBody<{ category: { id: string } }>(response);
}

describe("scenario: the live wire", () => {
  it("replays committed events from the backlog to a late subscriber", async () => {
    const tenant = await createTenantWithSession(testDb);
    const first = await createCategory(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
      "Starters",
    );
    const second = await createCategory(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
      "Mains",
    );

    const response = await app.request(`${BASE}?since=0`, {
      headers: {
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
    });
    expect(response.status).toBe(200);

    const text = await readStreamUntil(
      response,
      (chunk) =>
        (chunk.match(/event: catalog\.category\.created/g) ?? []).length >= 2,
    );
    const envelopes = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as {
        id: number;
        type: string;
        workspaceId: string;
        payload: { categoryId: string };
      })
      .filter((envelope) => envelope.type === "catalog.category.created");

    expect(envelopes).toHaveLength(2);
    expect(envelopes[0]?.id).toBeLessThan(envelopes[1]?.id as number);
    expect(envelopes.map((envelope) => envelope.payload.categoryId)).toEqual([
      first.category.id,
      second.category.id,
    ]);
    expect(
      envelopes.every((envelope) => envelope.workspaceId === tenant.workspace.id),
    ).toBe(true);
  });

  it("streams live and delivers signed webhooks to a real receiver", async () => {
    const tenant = await createTenantWithSession(testDb);
    const receiver = startWebhookReceiver();

    try {
      registerChannelSubscribers();

      // The owner points a webhook subscription at the local receiver; the
      // signing secret is returned exactly once.
      const created = await app.request(WEBHOOKS, {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
        body: JSON.stringify({ url: receiver.url, eventTypes: [] }),
      });
      expect(created.status).toBe(201);
      const subscription = await jsonBody<{
        subscription: { id: string; url: string };
        secret: string;
      }>(created);
      expect(subscription.secret).toMatch(/^whsec_/);
      expect(subscription.subscription.url).toBe(receiver.url);
      const subscriptionId = subscription.subscription.id;

      await quarantineForeignPendingWebhookRows(subscriptionId);

      // A dashboard opens the live stream before anything happens.
      const stream = await app.request(BASE, {
        headers: {
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
      });
      expect(stream.status).toBe(200);

      const registered = await pollUntil(
        () => countSseWorkspaceClients(tenant.workspace.id),
        (count) => count > 0,
      );
      expect(registered).toBeGreaterThan(0);

      // A mutation fans out to both channels at once.
      const category = await createCategory(
        tenant.cookie,
        tenant.organization.id,
        tenant.workspace.id,
        "Live Wire",
      );

      const streamText = await readStreamUntil(
        stream,
        (chunk) =>
          chunk.includes("event: catalog.category.created") &&
          chunk.includes(category.category.id),
      );
      expect(streamText).toContain(category.category.id);

      const received = await pollUntil(
        () => receiver.requests.length,
        (length) => length >= 1,
      );
      expect(received).toBe(1);
      const delivery = receiver.requests[0] as {
        url: string;
        body: string;
        signature: string | null;
      };
      const envelope = JSON.parse(delivery.body) as {
        id: number;
        type: string;
        workspaceId: string;
        payload: { categoryId: string };
      };
      expect(envelope).toMatchObject({
        type: "catalog.category.created",
        workspaceId: tenant.workspace.id,
        payload: { categoryId: category.category.id },
      });
      expect(delivery.signature).toBeTruthy();
      expect(
        verifyWebhookPayloadSignature(
          subscription.secret,
          delivery.body,
          delivery.signature as string,
        ),
      ).toBe(true);

      // The delivery table shows the settled attempt.
      const deliveries = await pollUntil(
        async () =>
          jsonBody<{
            deliveries: Array<{
              id: string;
              eventSeq: number;
              status: string;
              eventType: string | null;
            }>;
          }>(
            await app.request(`${WEBHOOKS}/${subscriptionId}/deliveries`, {
              headers: {
                cookie: tenant.cookie,
                ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
              },
            }),
          ),
        (body) => body.deliveries.some((row) => row.status === "delivered"),
      );
      const delivered = deliveries.deliveries.find(
        (row) => row.status === "delivered",
      );
      expect(delivered).toMatchObject({
        eventSeq: envelope.id,
        eventType: "catalog.category.created",
      });

      // Redelivery sends the same event again.
      const redelivered = await app.request(
        `${WEBHOOKS}/${subscriptionId}/deliveries/${delivered?.id}/redeliver`,
        {
          method: "POST",
          headers: {
            cookie: tenant.cookie,
            ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
          },
        },
      );
      expect(redelivered.status).toBe(200);
      expect(
        await jsonBody<{ delivery: { status: string; attempts: number } }>(
          redelivered,
        ),
      ).toMatchObject({ delivery: { status: "pending", attempts: 0 } });

      triggerWebhookDeliveryWorker();
      const receivedAfterRedelivery = await pollUntil(
        () => receiver.requests.length,
        (length) => length >= 2,
      );
      expect(receivedAfterRedelivery).toBe(2);
      expect(JSON.parse(receiver.requests[1]?.body as string)).toMatchObject({
        id: envelope.id,
      });

      // Deactivating the subscription stops deliveries.
      const deactivated = await app.request(`${WEBHOOKS}/${subscriptionId}`, {
        method: "PATCH",
        headers: {
          ...jsonHeaders(),
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
        body: JSON.stringify({ isActive: false }),
      });
      expect(deactivated.status).toBe(200);

      await createCategory(
        tenant.cookie,
        tenant.organization.id,
        tenant.workspace.id,
        "After Hours",
      );
      await pollUntil(
        () => receiver.requests.length,
        (length) => length > 2,
        1_000,
      );
      expect(receiver.requests).toHaveLength(2);

      // Deleting the subscription empties the list.
      const removed = await app.request(`${WEBHOOKS}/${subscriptionId}`, {
        method: "DELETE",
        headers: {
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
      });
      expect(removed.status).toBe(200);

      const listAfter = await jsonBody<{ subscriptions: unknown[] }>(
        await app.request(WEBHOOKS, {
          headers: {
            cookie: tenant.cookie,
            ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
          },
        }),
      );
      expect(listAfter.subscriptions).toHaveLength(0);
    } finally {
      unregisterChannelSubscribers();
      resetSseRegistry();
      receiver.stop();
    }
  });
});
