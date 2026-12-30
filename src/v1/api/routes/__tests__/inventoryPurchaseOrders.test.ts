import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import { createTenantWithSession } from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the purchase order lifecycle: create -> send -> receive
 * (partial, twice) -> close, plus the cancel path and validation errors.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/inventory";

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

async function createSupplier(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name = "Acme Foods",
) {
  const response = await app.request(`${BASE}/suppliers`, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name }),
  });
  if (response.status !== 201) {
    throw new Error(`supplier creation failed with status ${response.status}`);
  }
  return jsonBody<{ supplier: { id: string; name: string } }>(response);
}

async function createIngredient(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
) {
  const response = await app.request(`${BASE}/ingredients`, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name, baseUnit: "each", costPerBaseUnit: 0 }),
  });
  if (response.status !== 201) {
    throw new Error(`ingredient creation failed with status ${response.status}`);
  }
  return jsonBody<{ ingredient: { id: string } }>(response);
}

async function createOrder(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  supplierId: string,
  eggsId: string,
  // null creates an order without an expected delivery; the default pins
  // the common case.
  expectedAt: string | null = "2026-12-20T10:00:00.000Z",
) {
  const response = await app.request(`${BASE}/purchase-orders`, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({
      supplierId,
      expectedAt,
      reference: "PO-1",
      lines: [{ ingredientId: eggsId, quantity: 2, unit: "case", unitCost: 4800 }],
    }),
  });
  if (response.status !== 201) {
    throw new Error(`purchase order creation failed with status ${response.status}`);
  }
  return jsonBody<{
    purchaseOrder: {
      id: string;
      status: string;
      lines: Array<{ id: string; receivedQuantity: number }>;
    };
  }>(response);
}

describe("purchase orders", () => {
  it("walks the full lifecycle through the api", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const supplier = await createSupplier(cookie, organization.id, workspace.id);
    await app.request(`${BASE}/unit-conversions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "case", toUnit: "each", factor: 24 }),
    });
    const eggs = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Eggs",
    );

    const order = await createOrder(
      cookie,
      organization.id,
      workspace.id,
      supplier.supplier.id,
      eggs.ingredient.id,
    );
    expect(order.purchaseOrder.status).toBe("draft");
    expect(order.purchaseOrder.lines).toHaveLength(1);

    // A draft order cannot receive yet.
    const earlyReceive = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/receive`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          lines: [{ lineId: order.purchaseOrder.lines[0]!.id, quantity: 1 }],
        }),
      },
    );
    expect(earlyReceive.status).toBe(409);

    const sent = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/send`,
      { method: "POST", headers },
    );
    expect(sent.status).toBe(200);
    const sentBody = await jsonBody<{ purchaseOrder: { status: string } }>(sent);
    expect(sentBody.purchaseOrder.status).toBe("sent");

    // Partial receive, twice.
    const firstReceive = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/receive`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          lines: [{ lineId: order.purchaseOrder.lines[0]!.id, quantity: 1 }],
        }),
      },
    );
    expect(firstReceive.status).toBe(200);
    const firstBody = await jsonBody<{
      purchaseOrder: {
        status: string;
        receivedAt: string | null;
        lines: Array<{ receivedQuantity: number }>;
      };
    }>(firstReceive);
    expect(firstBody.purchaseOrder.status).toBe("received");
    expect(firstBody.purchaseOrder.receivedAt).not.toBeNull();
    expect(firstBody.purchaseOrder.lines[0]?.receivedQuantity).toBe(1);

    const secondReceive = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/receive`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          lines: [{ lineId: order.purchaseOrder.lines[0]!.id, quantity: 1 }],
        }),
      },
    );
    const secondBody = await jsonBody<{
      purchaseOrder: { lines: Array<{ receivedQuantity: number }> };
    }>(secondReceive);
    expect(secondBody.purchaseOrder.lines[0]?.receivedQuantity).toBe(2);

    // The ledger reflects the received goods.
    const stock = await app.request(`${BASE}/stock`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { stock: levels } = await jsonBody<{
      stock: Array<{ name: string; onHand: number }>;
    }>(stock);
    expect(levels.find((row) => row.name === "Eggs")?.onHand).toBe(48);

    const closed = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/close`,
      { method: "POST", headers },
    );
    expect(closed.status).toBe(200);

    const afterClose = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/receive`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          lines: [{ lineId: order.purchaseOrder.lines[0]!.id, quantity: 1 }],
        }),
      },
    );
    expect(afterClose.status).toBe(409);

    // The by-id read carries the lines; a foreign id is a 404.
    const detail = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}`,
      { headers: { cookie, ...tenantHeaders(organization.id, workspace.id) } },
    );
    const detailBody = await jsonBody<{
      purchaseOrder: { supplierName: string; lines: Array<unknown> };
    }>(detail);
    expect(detailBody.purchaseOrder.supplierName).toBe("Acme Foods");
    expect(detailBody.purchaseOrder.lines).toHaveLength(1);

    const foreign = await app.request(
      `${BASE}/purchase-orders/00000000-0000-4000-8000-0000000000aa`,
      { headers: { cookie, ...tenantHeaders(organization.id, workspace.id) } },
    );
    expect(foreign.status).toBe(404);
  });

  it("cancels a draft order and validates creation", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const supplier = await createSupplier(cookie, organization.id, workspace.id);
    const eggs = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Eggs",
    );

    await app.request(`${BASE}/unit-conversions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "case", toUnit: "each", factor: 24 }),
    });

    // An unknown ingredient is a 404; a unit without a conversion is a 409.
    const unknownIngredient = await app.request(`${BASE}/purchase-orders`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        supplierId: supplier.supplier.id,
        lines: [
          {
            ingredientId: "00000000-0000-4000-8000-0000000000aa",
            quantity: 1,
            unit: "case",
            unitCost: 1,
          },
        ],
      }),
    });
    expect(unknownIngredient.status).toBe(404);

    const unknownUnit = await app.request(`${BASE}/purchase-orders`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        supplierId: supplier.supplier.id,
        lines: [
          { ingredientId: eggs.ingredient.id, quantity: 1, unit: "pallet", unitCost: 1 },
        ],
      }),
    });
    expect(unknownUnit.status).toBe(409);

    const order = await createOrder(
      cookie,
      organization.id,
      workspace.id,
      supplier.supplier.id,
      eggs.ingredient.id,
    );

    const cancelled = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/cancel`,
      { method: "POST", headers },
    );
    expect(cancelled.status).toBe(200);
    const cancelledBody = await jsonBody<{ purchaseOrder: { status: string } }>(
      cancelled,
    );
    expect(cancelledBody.purchaseOrder.status).toBe("cancelled");

    // A cancelled order cannot be sent.
    const send = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/send`,
      { method: "POST", headers },
    );
    expect(send.status).toBe(409);
  });

  it("lists purchase orders with pagination and filters", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const acme = await createSupplier(
      cookie,
      organization.id,
      workspace.id,
      "Acme Foods",
    );
    const beach = await createSupplier(
      cookie,
      organization.id,
      workspace.id,
      "Beachside Produce",
    );
    await app.request(`${BASE}/unit-conversions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "case", toUnit: "each", factor: 24 }),
    });
    const eggs = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Eggs",
    );

    const first = await createOrder(
      cookie,
      organization.id,
      workspace.id,
      acme.supplier.id,
      eggs.ingredient.id,
    );
    const second = await createOrder(
      cookie,
      organization.id,
      workspace.id,
      beach.supplier.id,
      eggs.ingredient.id,
      "2026-12-25T10:00:00.000Z",
    );
    // No expected delivery — excluded whenever a window bound is given.
    const third = await createOrder(
      cookie,
      organization.id,
      workspace.id,
      acme.supplier.id,
      eggs.ingredient.id,
      null,
    );

    const list = async (query = "") => {
      const response = await app.request(`${BASE}/purchase-orders${query}`, {
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      });
      return {
        response,
        body: await jsonBody<{
          purchaseOrders: Array<{ id: string }>;
          total: number;
        }>(response),
      };
    };

    // Newest first, with the unpaginated total.
    const all = await list();
    expect(all.response.status).toBe(200);
    expect(all.body.total).toBe(3);
    expect(all.body.purchaseOrders.map((order) => order.id)).toEqual([
      third.purchaseOrder.id,
      second.purchaseOrder.id,
      first.purchaseOrder.id,
    ]);

    // limit/offset paginate without changing total.
    const page = await list("?limit=1&offset=1");
    expect(page.body.total).toBe(3);
    expect(page.body.purchaseOrders.map((order) => order.id)).toEqual([
      second.purchaseOrder.id,
    ]);

    // The status filter.
    const sent = await app.request(
      `${BASE}/purchase-orders/${third.purchaseOrder.id}/send`,
      { method: "POST", headers },
    );
    expect(sent.status).toBe(200);
    const byStatus = await list("?status=sent");
    expect(byStatus.body.total).toBe(1);
    expect(byStatus.body.purchaseOrders[0]?.id).toBe(third.purchaseOrder.id);

    // Supplier filters: the exact id and a case-insensitive name substring.
    const bySupplierId = await list(`?supplierId=${beach.supplier.id}`);
    expect(bySupplierId.body.total).toBe(1);
    expect(bySupplierId.body.purchaseOrders[0]?.id).toBe(second.purchaseOrder.id);
    const bySupplierName = await list("?supplierName=beachside");
    expect(bySupplierName.body.total).toBe(1);
    expect(bySupplierName.body.purchaseOrders[0]?.id).toBe(second.purchaseOrder.id);

    // The expected-delivery window (the null-expected order stays out).
    const byWindow = await list(
      "?expectedFrom=2026-12-21T00:00:00.000Z&expectedTo=2026-12-26T00:00:00.000Z",
    );
    expect(byWindow.body.total).toBe(1);
    expect(byWindow.body.purchaseOrders[0]?.id).toBe(second.purchaseOrder.id);

    // An out-of-range limit is a 400.
    const badLimit = await list("?limit=0");
    expect(badLimit.response.status).toBe(400);
  });

  it("edits a draft order and refuses a sent one", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const orderUrl = (id: string) => `${BASE}/purchase-orders/${id}`;
    const acme = await createSupplier(
      cookie,
      organization.id,
      workspace.id,
      "Acme Foods",
    );
    const beach = await createSupplier(
      cookie,
      organization.id,
      workspace.id,
      "Beachside Produce",
    );
    await app.request(`${BASE}/unit-conversions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "case", toUnit: "each", factor: 24 }),
    });
    const eggs = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Eggs",
    );
    const flour = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Flour",
    );

    const order = await createOrder(
      cookie,
      organization.id,
      workspace.id,
      acme.supplier.id,
      eggs.ingredient.id,
    );

    // Validation errors reuse create's rules: duplicate ingredient (409),
    // a unit without a conversion (409), an unknown ingredient (404).
    const duplicate = await app.request(orderUrl(order.purchaseOrder.id), {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        lines: [
          { ingredientId: eggs.ingredient.id, quantity: 1, unit: "each", unitCost: 1 },
          { ingredientId: eggs.ingredient.id, quantity: 2, unit: "each", unitCost: 2 },
        ],
      }),
    });
    expect(duplicate.status).toBe(409);

    const unknownUnit = await app.request(orderUrl(order.purchaseOrder.id), {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        lines: [
          { ingredientId: flour.ingredient.id, quantity: 1, unit: "pallet", unitCost: 1 },
        ],
      }),
    });
    expect(unknownUnit.status).toBe(409);

    const unknownIngredient = await app.request(orderUrl(order.purchaseOrder.id), {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        lines: [
          {
            ingredientId: "00000000-0000-4000-8000-0000000000aa",
            quantity: 1,
            unit: "each",
            unitCost: 1,
          },
        ],
      }),
    });
    expect(unknownIngredient.status).toBe(404);

    // Header-only update: supplier swap, delivery date, reference.
    const headerPatch = await app.request(orderUrl(order.purchaseOrder.id), {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        supplierId: beach.supplier.id,
        expectedAt: "2026-12-30T08:00:00.000Z",
        reference: "PO-2",
      }),
    });
    expect(headerPatch.status).toBe(200);
    const headerBody = await jsonBody<{
      purchaseOrder: {
        supplierId: string;
        supplierName: string;
        expectedAt: string | null;
        reference: string | null;
        lines: Array<{ id: string }>;
      };
    }>(headerPatch);
    expect(headerBody.purchaseOrder.supplierId).toBe(beach.supplier.id);
    expect(headerBody.purchaseOrder.supplierName).toBe("Beachside Produce");
    expect(headerBody.purchaseOrder.expectedAt).not.toBeNull();
    expect(new Date(headerBody.purchaseOrder.expectedAt!).toISOString()).toBe(
      "2026-12-30T08:00:00.000Z",
    );
    expect(headerBody.purchaseOrder.reference).toBe("PO-2");
    // Lines untouched by a header-only patch.
    expect(headerBody.purchaseOrder.lines[0]?.id).toBe(
      order.purchaseOrder.lines[0]?.id,
    );

    // Lines replace: the eggs line is rewritten as one flour line.
    const linesPatch = await app.request(orderUrl(order.purchaseOrder.id), {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        lines: [
          { ingredientId: flour.ingredient.id, quantity: 3, unit: "each", unitCost: 120 },
        ],
      }),
    });
    expect(linesPatch.status).toBe(200);
    const linesBody = await jsonBody<{
      purchaseOrder: {
        lines: Array<{ ingredientId: string; quantity: number; unitCost: number }>;
      };
    }>(linesPatch);
    expect(linesBody.purchaseOrder.lines).toHaveLength(1);
    expect(linesBody.purchaseOrder.lines[0]?.ingredientId).toBe(
      flour.ingredient.id,
    );

    // A nullable field can be cleared.
    const clearPatch = await app.request(orderUrl(order.purchaseOrder.id), {
      method: "PATCH",
      headers,
      body: JSON.stringify({ expectedAt: null }),
    });
    expect(clearPatch.status).toBe(200);
    const clearBody = await jsonBody<{
      purchaseOrder: { expectedAt: string | null };
    }>(clearPatch);
    expect(clearBody.purchaseOrder.expectedAt).toBeNull();

    // A no-change patch returns the current row without a new audit row.
    const noChange = await app.request(orderUrl(order.purchaseOrder.id), {
      method: "PATCH",
      headers,
      body: JSON.stringify({ reference: "PO-2" }),
    });
    expect(noChange.status).toBe(200);

    const feedResponse = await app.request(
      `/api/v1/workspace/activity?entityType=purchase_order&entityId=${order.purchaseOrder.id}`,
      { headers: { cookie, ...tenantHeaders(organization.id, workspace.id) } },
    );
    const feed = await jsonBody<{ activity: Array<{ action: string }> }>(
      feedResponse,
    );
    const updates = feed.activity.filter((row) => row.action === "updated");
    // One per change (header, lines, clear), none for the no-change patch.
    expect(updates).toHaveLength(3);

    // Once sent, the document is frozen.
    const sent = await app.request(
      `${BASE}/purchase-orders/${order.purchaseOrder.id}/send`,
      { method: "POST", headers },
    );
    expect(sent.status).toBe(200);
    const frozenPatch = await app.request(orderUrl(order.purchaseOrder.id), {
      method: "PATCH",
      headers,
      body: JSON.stringify({ reference: "PO-3" }),
    });
    expect(frozenPatch.status).toBe(409);

    // A foreign id is a 404.
    const foreign = await app.request(
      orderUrl("00000000-0000-4000-8000-0000000000aa"),
      { method: "PATCH", headers, body: JSON.stringify({ reference: "PO-9" }) },
    );
    expect(foreign.status).toBe(404);
  });
});
