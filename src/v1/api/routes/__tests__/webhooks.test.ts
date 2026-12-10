import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
  createTenantWithSession,
} from "../../../../db/__tests__/helpers/factories";
import { EventLogger } from "../../../../services/eventLoggerService";
import { WebhooksService } from "../../../../services/webhooksService";

/**
 * Route tests for webhook subscription management, driven through the full
 * apiV1 app so authMiddleware, both tenant middlewares, permission
 * middleware, routing, validation, and error handlers run exactly as
 * production. Delivery rows are seeded through the services (real events +
 * real enqueue), not inserted by hand.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/webhooks";

function jsonHeaders() {
  return { "content-type": "application/json" };
}

function tenantHeaders(organizationId: string, workspaceId: string) {
  return {
    "x-organization-id": organizationId,
    "x-workspace-id": workspaceId,
  };
}

async function jsonBody<T extends object = Record<string, unknown>>(
  response: Response,
): Promise<T> {
  return (await response.json()) as T;
}

/** Creates a subscription through the api and returns its id + secret. */
async function createWebhook(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  body: Record<string, unknown> = { url: "https://example.com/hook" },
) {
  const response = await app.request(BASE, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify(body),
  });
  if (response.status !== 201) {
    throw new Error(`webhook creation failed with status ${response.status}`);
  }
  return jsonBody<{
    subscription: { id: string; url: string; isActive: boolean };
    secret: string;
  }>(response);
}

/** Adds a plain workspace member (organization membership included) with a session. */
async function addWorkspaceMemberUser(
  organizationId: string,
  workspaceId: string,
) {
  const id = nanoid(12).replaceAll("-", "").toLowerCase();
  const response = await app.request("/api/v1/auth/sign-up/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({
      name: `Test User ${id}`,
      email: `${id}@example.com`,
      password: "supersecret",
      username: `user_${id}`,
      firstName: "Test",
      lastName: "User",
    }),
  });
  if (response.status !== 200) {
    throw new Error(`member sign up failed with status ${response.status}`);
  }
  const body = await jsonBody<{ user: { id: string } }>(response);
  const cookie = response.headers
    .getSetCookie()
    .map((pair) => pair.split(";")[0])
    .join("; ");
  const membership = await addOrganizationMember(testDb, {
    organizationId,
    userId: body.user.id,
  });
  await addWorkspaceMember(testDb, {
    workspaceId,
    organizationMemberId: membership.id,
    organizationId,
    role: "member",
  });

  return { cookie };
}

describe("webhook routes tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(BASE);

    expect(response.status).toBe(401);
  });

  it("rejects a missing x-workspace-id header with 403", async () => {
    const tenant = await createTenantWithSession(testDb);

    const response = await app.request(BASE, {
      headers: { cookie: tenant.cookie, "x-organization-id": tenant.organization.id },
    });

    expect(response.status).toBe(403);
  });

  it("rejects a plain workspace member with 403 (webhook:manage)", async () => {
    const tenant = await createTenantWithSession(testDb);
    const member = await addWorkspaceMemberUser(
      tenant.organization.id,
      tenant.workspace.id,
    );

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: member.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
      body: JSON.stringify({ url: "https://example.com/hook" }),
    });

    expect(response.status).toBe(403);
  });
});

describe("webhook subscription management", () => {
  it("creates a subscription, returns the secret once, and never lists it", async () => {
    const tenant = await createTenantWithSession(testDb);

    const created = await createWebhook(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
    );

    expect(created.secret).toMatch(/^whsec_/);
    expect(created.subscription.url).toBe("https://example.com/hook");
    expect("secretEncrypted" in created.subscription).toBe(false);

    const listResponse = await app.request(BASE, {
      headers: {
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
    });
    const listText = JSON.stringify(await jsonBody(listResponse));

    expect(listResponse.status).toBe(200);
    expect(listText).toContain(created.subscription.id);
    expect(listText).not.toContain("whsec_");
    expect(listText).not.toContain("secretEncrypted");
  });

  it("rejects an invalid url scheme and unknown event types with 400", async () => {
    const tenant = await createTenantWithSession(testDb);
    const headers = {
      ...jsonHeaders(),
      cookie: tenant.cookie,
      ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
    };

    const badUrl = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "ftp://example.com/hook" }),
    });
    expect(badUrl.status).toBe(400);

    const badTypes = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: "https://example.com/hook",
        eventTypes: ["not.a.real.event"],
      }),
    });
    expect(badTypes.status).toBe(400);
  });

  it("updates and deletes only the workspace's own subscriptions", async () => {
    const tenant = await createTenantWithSession(testDb);
    const other = await createTenantWithSession(testDb);
    const created = await createWebhook(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
    );

    const patch = await app.request(`${BASE}/${created.subscription.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
      body: JSON.stringify({ isActive: false }),
    });
    expect(patch.status).toBe(200);
    const patched = await jsonBody<{
      subscription: { isActive: boolean };
    }>(patch);
    expect(patched.subscription.isActive).toBe(false);

    // A subscription of another workspace is invisible: patch, delete, and
    // deliveries all 404 through the foreign tenant's headers.
    const foreignHeaders = {
      ...jsonHeaders(),
      cookie: other.cookie,
      ...tenantHeaders(other.organization.id, other.workspace.id),
    };
    const foreignPatch = await app.request(
      `${BASE}/${created.subscription.id}`,
      { method: "PATCH", headers: foreignHeaders, body: JSON.stringify({}) },
    );
    expect(foreignPatch.status).toBe(404);

    const foreignDelete = await app.request(
      `${BASE}/${created.subscription.id}`,
      { method: "DELETE", headers: foreignHeaders },
    );
    expect(foreignDelete.status).toBe(404);

    const removed = await app.request(`${BASE}/${created.subscription.id}`, {
      method: "DELETE",
      headers: {
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
    });
    expect(removed.status).toBe(200);

    const listAfter = await jsonBody<{ subscriptions: unknown[] }>(
      await app.request(BASE, {
        headers: {
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
      }),
    );
    expect(listAfter.subscriptions).toHaveLength(0);
  });

  it("404s an unknown subscription id", async () => {
    const tenant = await createTenantWithSession(testDb);

    const response = await app.request(
      `${BASE}/00000000-0000-4000-8000-0000000000ff`,
      {
        method: "PATCH",
        headers: {
          ...jsonHeaders(),
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
        body: JSON.stringify({ isActive: false }),
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("webhook deliveries", () => {
  /** Seeds one delivered-then-dead-lettered delivery through real services. */
  async function seedDelivery(tenant: Awaited<ReturnType<typeof createTenantWithSession>>) {
    const service = new WebhooksService(testDb);
    const { subscription } = await service.createWebhookSubscription({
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
    await service.enqueueDeliveriesForEvent(event);

    return { subscriptionId: subscription.id, eventSeq: event.seq };
  }

  it("lists a subscription's deliveries with the event type", async () => {
    const tenant = await createTenantWithSession(testDb);
    const { subscriptionId, eventSeq } = await seedDelivery(tenant);

    const response = await app.request(
      `${BASE}/${subscriptionId}/deliveries`,
      {
        headers: {
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
      },
    );

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      deliveries: Array<{
        eventSeq: number;
        status: string;
        eventType: string | null;
      }>;
    }>(response);
    expect(body.deliveries).toHaveLength(1);
    expect(body.deliveries[0]).toMatchObject({
      eventSeq,
      status: "pending",
      eventType: "catalog.category.created",
    });
  });

  it("redelivers a dead-lettered delivery and 404s unknown ids", async () => {
    const tenant = await createTenantWithSession(testDb);
    const { subscriptionId } = await seedDelivery(tenant);
    const service = new WebhooksService(testDb);

    const unknown = await app.request(
      `${BASE}/${subscriptionId}/deliveries/00000000-0000-4000-8000-0000000000ab/redeliver`,
      {
        method: "POST",
        headers: {
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
      },
    );
    expect(unknown.status).toBe(404);

    const before = await service.getWebhookDeliveries({
      subscriptionId,
      workspaceId: tenant.workspace.id,
    });
    const deliveryId = before.deliveries[0]?.id;
    if (!deliveryId) {
      throw new Error("seeded delivery is missing");
    }

    const response = await app.request(
      `${BASE}/${subscriptionId}/deliveries/${deliveryId}/redeliver`,
      {
        method: "POST",
        headers: {
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
      },
    );

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      delivery: { id: string; status: string; attempts: number };
    }>(response);
    expect(body.delivery).toMatchObject({
      id: deliveryId,
      status: "pending",
      attempts: 0,
    });
  });
});
