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
) {
  const response = await app.request(`${BASE}/suppliers`, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name: "Acme Foods" }),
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
      expectedAt: "2026-12-20T10:00:00.000Z",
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
});
