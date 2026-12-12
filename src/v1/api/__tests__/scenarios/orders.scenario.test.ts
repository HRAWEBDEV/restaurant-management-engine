import { describe, expect, it } from "bun:test";
import {
  app,
  createOrganizationAccount,
  jsonBody,
  jsonHeaders,
  signUpPersona,
  tenantHeaders,
} from "./helpers";

const BASE = "/api/v1/workspace/orders";

/**
 * Journey 6 — the orders engine is live (Phase 4). The owner seats a
 * table, opens a dine-in order, prices resolve server-side from a
 * catalog item, a course fires (order -> in_progress), a comp with
 * reason lands manager-approved, a discount applies, checks split, and
 * the guest's public status token reads without a session. The takeaway
 * side covers the cancel lifecycle and the idempotent retry.
 */
describe("scenario: running an order end to end", () => {
  it("seats, orders, fires, comps, discounts, and splits checks", async () => {
    const owner = await signUpPersona();
    const account = await createOrganizationAccount(owner.cookie);
    const organizationId = account.organization.id;
    const workspaceId = account.workspace.id;
    const headers = {
      ...jsonHeaders(),
      cookie: owner.cookie,
      ...tenantHeaders(organizationId, workspaceId),
    };

    // A tiny catalog: one item with a tax rate.
    const tax = await jsonBody<{ taxClass: { id: string } }>(
      await app.request("/api/v1/workspace/catalog/tax-classes", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Sales tax", rate: 825 }),
      }),
    );
    const item = await jsonBody<{ item: { id: string; name: string } }>(
      await app.request("/api/v1/workspace/catalog/items", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Scenario Burger",
          basePrice: 1000,
          taxClassId: tax.taxClass.id,
        }),
      }),
    );
    expect(item.item.id).toBeTruthy();

    // Seat a table, then open the order on it.
    const table = await jsonBody<{ table: { id: string } }>(
      await app.request("/api/v1/workspace/floor/tables", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Order T1", seatCount: 4 }),
      }),
    );
    const seated = await jsonBody<{ table: { state: string } }>(
      await app.request(`/api/v1/workspace/floor/tables/${table.table.id}/seat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ partySize: 2 }),
      }),
    );
    expect(seated.table.state).toBe("seated");

    const created = await jsonBody<{ order: { id: string; version: number } }>(
      await app.request(BASE, {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "dine_in", tableId: table.table.id }),
      }),
    );
    expect(created.order.version).toBe(1);

    const placed = await jsonBody<{ order: { status: string; version: number } }>(
      await app.request(`${BASE}/${created.order.id}/place`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: created.order.version }),
      }),
    );
    expect(placed.order.status).toBe("open");

    // Items price server-side: two burgers, 2 x 1000.
    const withItems = await jsonBody<{
      order: { version: number; subtotal: number };
      lineItems: [{ id: string }, { id: string }];
    }>(
      await app.request(`${BASE}/${created.order.id}/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          version: placed.order.version,
          items: [
            { menuItemId: item.item.id, quantity: 1 },
            { menuItemId: item.item.id, quantity: 1 },
          ],
        }),
      }),
    );
    expect(withItems.order.subtotal).toBe(2000);
    const firstLineId = withItems.lineItems[0]?.id;
    if (!firstLineId) throw new Error("first line item missing");

    // Fire the round.
    const course = await jsonBody<{ order: { version: number }; course: { id: string } }>(
      await app.request(`${BASE}/${created.order.id}/courses`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: withItems.order.version, name: "Mains" }),
      }),
    );
    const fired = await jsonBody<{ order: { status: string } }>(
      await app.request(
        `${BASE}/${created.order.id}/courses/${course.course.id}/fire`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ version: course.order.version }),
        },
      ),
    );
    expect(fired.order.status).toBe("in_progress");

    // Comp one burger (owner carries the organization-level grant).
    const comped = await jsonBody<{ order: { subtotal: number; version: number } }>(
      await app.request(
        `${BASE}/${created.order.id}/items/${firstLineId}/comp`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            version: course.order.version + 1,
            reason: "burnt patty",
          }),
        },
      ),
    );
    expect(comped.order.subtotal).toBe(1000);

    // 10% off the order.
    const discounted = await jsonBody<{ order: { discountTotal: number; version: number } }>(
      await app.request(`${BASE}/${created.order.id}/discounts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          version: comped.order.version,
          type: "percent",
          value: 1000,
          reason: "manager: late food",
        }),
      }),
    );
    expect(discounted.order.discountTotal).toBe(100);

    // Split the surviving item onto a second check.
    const secondCheck = await jsonBody<{ order: { version: number }; check: { id: string } }>(
      await app.request(`${BASE}/${created.order.id}/checks`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: discounted.order.version }),
      }),
    );
    const aggregate = await jsonBody<{
      checks: [{ id: string; lineItemIds: string[] }];
    }>(
      await app.request(`${BASE}/${created.order.id}`, { headers }),
    );
    const defaultCheck = aggregate.checks[0];
    if (!defaultCheck) throw new Error("default check missing");

    const split = await app.request(
      `${BASE}/${created.order.id}/checks/${defaultCheck.id}/split`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          version: secondCheck.order.version,
          lineItemIds: [firstLineId],
        }),
      },
    );
    expect(split.status).toBe(200);

    // The guest's public token reads with no session and no tenant headers.
    const readBack = await jsonBody<{ order: { publicToken: string | null } }>(
      await app.request(`${BASE}/${created.order.id}`, { headers }),
    );
    expect(readBack.order.publicToken).toBeTruthy();
    const publicStatus = await app.request(
      `${BASE}/public/${readBack.order.publicToken}`,
    );
    expect(publicStatus.status).toBe(200);
    const publicBody = await jsonBody<{ order: { status: string } | null }>(
      publicStatus,
    );
    expect(publicBody.order?.status).toBe("in_progress");
  });

  it("runs a takeaway order with an idempotent retry and a cancel", async () => {
    const owner = await signUpPersona();
    const account = await createOrganizationAccount(owner.cookie);
    const headers = {
      ...jsonHeaders(),
      cookie: owner.cookie,
      ...tenantHeaders(account.organization.id, account.workspace.id),
    };

    const key = `scenario-takeaway-${Math.random().toString(36).slice(2)}`;
    const first = await app.request(BASE, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": key },
      body: JSON.stringify({ type: "takeaway", customerName: "Dana" }),
    });
    expect(first.status).toBe(201);
    const firstBody = await jsonBody<{ order: { id: string } }>(first);

    // Flaky wifi: the POS retries with the same key.
    const retry = await app.request(BASE, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": key },
      body: JSON.stringify({ type: "takeaway", customerName: "Dana" }),
    });
    expect(retry.status).toBe(201);
    const retryBody = await jsonBody<{ order: { id: string } }>(retry);
    expect(retryBody.order.id).toBe(firstBody.order.id);

    // Cancel the takeaway (nothing fired).
    const placed = await jsonBody<{ order: { version: number } }>(
      await app.request(`${BASE}/${firstBody.order.id}/place`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: 1 }),
      }),
    );
    const cancelled = await app.request(`${BASE}/${firstBody.order.id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: placed.order.version }),
    });
    expect(cancelled.status).toBe(200);
    const cancelledBody = await jsonBody<{ order: { status: string } }>(
      cancelled,
    );
    expect(cancelledBody.order.status).toBe("cancelled");
  });
});
