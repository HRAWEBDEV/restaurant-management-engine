import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  createTenantWithSession,
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";
import { orders } from "../../../../db/schemas/orders";
import { menuItems } from "../../../../db/schemas/menuItems";
import { TaxClassesService } from "../../../../services/taxClassesService";
import { MenuItemsService } from "../../../../services/menuItemsService";
import { TablesService } from "../../../../services/tablesService";

/**
 * Route tests for the order endpoints, driven through the full apiV1 app
 * so authMiddleware, both tenant middlewares, permission middleware,
 * routing, validation, idempotency, and error handlers run exactly as
 * production. Covers tenancy, the permission matrix (member vs admin vs
 * org owner), optimistic concurrency, the Idempotency-Key replay, and the
 * public status read mounted before the auth guard.
 */

const app = apiV1Routes;
const BASE = "/api/v1/workspace/orders";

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

type OrderPayload = {
  order: {
    id: string;
    orderNumber: number;
    status: string;
    version: number;
    subtotal: number;
    total: number;
    publicToken: string | null;
  };
};

async function createOrderViaApi(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return app.request(BASE, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
      ...headers,
    },
    body: JSON.stringify({ type: "takeaway", ...body }),
  });
}

async function createSeededWorkspace() {
  const tenant = await createTenantWithSession(testDb);
  const taxClassesService = new TaxClassesService(testDb);
  const menuItemsService = new MenuItemsService(testDb);
  const tablesService = new TablesService(testDb);

  const { taxClass } = await taxClassesService.createTaxClass({
    workspaceId: tenant.workspace.id,
    userId: tenant.user.id,
    name: "Sales tax",
    rate: 825,
  });
  if (!taxClass) throw new Error("tax class missing");

  const { item } = await menuItemsService.createMenuItem({
    workspaceId: tenant.workspace.id,
    userId: tenant.user.id,
    name: "Route Burger",
    basePrice: 1000,
    taxClassId: taxClass.id,
  });
  if (!item) throw new Error("menu item missing");

  const { table } = await tablesService.createTable({
    workspaceId: tenant.workspace.id,
    userId: tenant.user.id,
    name: "Route T1",
    seatCount: 4,
    sectionId: null,
    posX: null,
    posY: null,
  });
  if (!table) throw new Error("table missing");

  return { ...tenant, itemId: item.id, tableId: table.id };
}

/** Adds a signed-in workspace member (role configurable) to the tenant. */
async function addMemberWithSession(
  organizationId: string,
  workspaceId: string,
  role: "admin" | "member",
) {
  const id = nanoid(12).replaceAll("-", "").toLowerCase();
  const signUp = await app.request("/api/v1/auth/sign-up/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({
      name: `Member ${id}`,
      email: `${id}@example.com`,
      password: "supersecret",
      username: `user_${id}`,
      firstName: "Test",
      lastName: "Member",
    }),
  });
  if (signUp.status !== 200) {
    throw new Error(`sign up failed with status ${signUp.status}`);
  }
  const signUpBody = await jsonBody<{ user: { id: string } }>(signUp);
  const setCookie = signUp.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

  const membership = await addOrganizationMember(testDb, {
    organizationId,
    userId: signUpBody.user.id,
  });
  await addWorkspaceMember(testDb, {
    workspaceId,
    organizationMemberId: membership.id,
    organizationId,
    role,
  });

  return { userId: signUpBody.user.id, cookie: setCookie };
}

describe("orders routes: tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(BASE);
    expect(response.status).toBe(401);
  });

  it("lets a plain workspace member take orders but gates void/comp/discount/cancel", async () => {
    const tenant = await createSeededWorkspace();
    const member = await addMemberWithSession(
      tenant.organization.id,
      tenant.workspace.id,
      "member",
    );

    const memberHeaders = {
      ...jsonHeaders(),
      cookie: member.cookie,
      ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
    };

    const created = await createOrderViaApi(
      member.cookie,
      tenant.organization.id,
      tenant.workspace.id,
    );
    expect(created.status).toBe(201);
    const { order } = await jsonBody<OrderPayload>(created);

    // Member places the order.
    const placed = await app.request(`${BASE}/${order.id}/place`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ version: order.version }),
    });
    expect(placed.status).toBe(200);

    // Member adds items (order:item:add is member-granted).
    const items = await app.request(`${BASE}/${order.id}/items`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        version: order.version + 1,
        items: [{ menuItemId: tenant.itemId, quantity: 1 }],
      }),
    });
    expect(items.status).toBe(200);
    const itemsBody = await jsonBody<{
      lineItems: [{ id: string }];
      order: { version: number };
    }>(items);
    const lineItemId = itemsBody.lineItems[0].id;
    const currentVersion = itemsBody.order.version;

    // Member cannot void (admin-only).
    const voided = await app.request(
      `${BASE}/${order.id}/items/${lineItemId}/void`,
      {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ version: currentVersion, reason: "nope" }),
      },
    );
    expect(voided.status).toBe(403);

    // Member cannot apply discounts.
    const discounted = await app.request(`${BASE}/${order.id}/discounts`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        version: currentVersion,
        type: "amount",
        value: 100,
        reason: "nope",
      }),
    });
    expect(discounted.status).toBe(403);

    // Member cannot cancel.
    const cancelled = await app.request(`${BASE}/${order.id}/cancel`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ version: currentVersion }),
    });
    expect(cancelled.status).toBe(403);

    // The owner comps the item through the organization-level grant.
    const comped = await app.request(
      `${BASE}/${order.id}/items/${lineItemId}/comp`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie: tenant.cookie,
          ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
        },
        body: JSON.stringify({
          version: currentVersion,
          reason: "service recovery",
        }),
      },
    );
    expect(comped.status).toBe(200);
  });
});

describe("orders routes: concurrency, idempotency, and errors", () => {
  it("rejects a stale version with 409 and reports the mismatch", async () => {
    const tenant = await createSeededWorkspace();
    const created = await createOrderViaApi(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
    );
    const { order } = await jsonBody<OrderPayload>(created);

    const stale = await app.request(`${BASE}/${order.id}/place`, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
      body: JSON.stringify({ version: order.version + 4 }),
    });
    expect(stale.status).toBe(409);
    const body = await jsonBody<{ message?: string }>(stale);
    expect(body.message).toMatch(/version mismatch/);
  });

  it("replays the stored response for a retried Idempotency-Key", async () => {
    const tenant = await createSeededWorkspace();
    const key = `route-key-${nanoid(8)}`;
    const headers = {
      ...jsonHeaders(),
      cookie: tenant.cookie,
      ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      "Idempotency-Key": key,
    };

    const first = await createOrderViaApi(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
      {},
      { "Idempotency-Key": key },
    );
    expect(first.status).toBe(201);
    const firstBody = await jsonBody<OrderPayload>(first);

    const retry = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "takeaway" }),
    });
    expect(retry.status).toBe(201);
    const retryBody = await jsonBody<OrderPayload>(retry);
    expect(retryBody.order.id).toBe(firstBody.order.id);

    // Exactly one order was created despite the retry.
    const rows = await testDb
      .select()
      .from(orders)
      .where(eq(orders.workspaceId, tenant.workspace.id));
    expect(rows).toHaveLength(1);
  });

  it("rejects the same key with a different body (409)", async () => {
    const tenant = await createSeededWorkspace();
    const key = `route-key-${nanoid(8)}`;

    const first = await createOrderViaApi(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
      {},
      { "Idempotency-Key": key },
    );
    expect(first.status).toBe(201);

    const reused = await createOrderViaApi(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
      { notes: "different request" },
      { "Idempotency-Key": key },
    );
    expect(reused.status).toBe(409);
  });

  it("reports another workspace's order as 404", async () => {
    const tenant = await createSeededWorkspace();
    const other = await createSeededWorkspace();

    const created = await createOrderViaApi(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
    );
    const { order } = await jsonBody<OrderPayload>(created);

    const foreign = await app.request(`${BASE}/${order.id}`, {
      headers: {
        ...jsonHeaders(),
        cookie: other.cookie,
        ...tenantHeaders(other.organization.id, other.workspace.id),
      },
    });
    expect(foreign.status).toBe(404);
  });

  it("refuses an 86'd item with 409", async () => {
    const tenant = await createSeededWorkspace();
    const menuItemsService = new MenuItemsService(testDb);
    await menuItemsService.setSoldOut({
      id: tenant.itemId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      until: null,
    });

    const created = await createOrderViaApi(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
    );
    const { order } = await jsonBody<OrderPayload>(created);

    const placed = await app.request(`${BASE}/${order.id}/place`, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
      body: JSON.stringify({ version: order.version }),
    });
    const placedBody = await jsonBody<OrderPayload>(placed);

    const items = await app.request(`${BASE}/${order.id}/items`, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
      body: JSON.stringify({
        version: placedBody.order.version,
        items: [{ menuItemId: tenant.itemId, quantity: 1 }],
      }),
    });
    expect(items.status).toBe(409);
  });
});

describe("public order status route", () => {
  it("serves the status page without authentication and hides unknown tokens", async () => {
    const tenant = await createSeededWorkspace();
    const created = await createOrderViaApi(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
    );
    const { order } = await jsonBody<OrderPayload>(created);

    expect(order.publicToken).toBeTruthy();

    // No cookie, no tenant headers.
    const status = await app.request(
      `${BASE}/public/${order.publicToken}`,
    );
    expect(status.status).toBe(200);
    const statusBody = await jsonBody<{
      order: { orderNumber: number; status: string } | null;
    }>(status);
    expect(statusBody.order?.orderNumber).toBe(order.orderNumber);
    expect(statusBody.order?.status).toBe("draft");

    const unknown = await app.request(
      `${BASE}/public/00000000-0000-4000-8000-000000000000`,
    );
    expect(unknown.status).toBe(200);
    const unknownBody = await jsonBody<{ order: unknown }>(unknown);
    expect(unknownBody.order).toBeNull();
  });
});
