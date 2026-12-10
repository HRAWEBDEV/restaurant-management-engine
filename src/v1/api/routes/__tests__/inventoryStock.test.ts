import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import { createTenantWithSession } from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the inventory ledger endpoints: unit conversions, the
 * on-hand stock projection, waste, and manual adjustments.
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

async function createIngredient(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  body: { name: string; baseUnit: "gram" | "ml" | "each" },
) {
  const response = await app.request(`${BASE}/ingredients`, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify(body),
  });
  if (response.status !== 201) {
    throw new Error(`ingredient creation failed with status ${response.status}`);
  }
  return jsonBody<{ ingredient: { id: string; name: string } }>(response);
}

describe("unit conversions", () => {
  it("declares, lists, and deletes conversions", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const created = await app.request(`${BASE}/unit-conversions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "case", toUnit: "each", factor: 24 }),
    });
    expect(created.status).toBe(201);

    // Identity conversions are implicit — declaring one is a 400.
    const identity = await app.request(`${BASE}/unit-conversions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "gram", toUnit: "gram", factor: 1 }),
    });
    expect(identity.status).toBe(400);

    const duplicate = await app.request(`${BASE}/unit-conversions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "case", toUnit: "each", factor: 25 }),
    });
    expect(duplicate.status).toBe(409);

    const listed = await app.request(`${BASE}/unit-conversions`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { conversions } = await jsonBody<{
      conversions: Array<{ id: string; fromUnit: string; factor: number }>;
    }>(listed);
    expect(conversions).toHaveLength(1);
    expect(conversions[0]).toMatchObject({ fromUnit: "case", factor: 24 });

    const deleted = await app.request(
      `${BASE}/unit-conversions/${conversions[0]!.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );
    expect(deleted.status).toBe(200);

    const gone = await app.request(
      `${BASE}/unit-conversions/${conversions[0]!.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );
    expect(gone.status).toBe(404);
  });
});

describe("stock ledger", () => {
  it("records waste through a conversion and projects on-hand", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const eggs = await createIngredient(cookie, organization.id, workspace.id, {
      name: "Eggs",
      baseUnit: "each",
    });

    await app.request(`${BASE}/unit-conversions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "case", toUnit: "each", factor: 24 }),
    });

    // Waste half a case: 12 each deplete.
    const wasted = await app.request(`${BASE}/waste`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ingredientId: eggs.ingredient.id,
        quantity: 0.5,
        unit: "case",
        reason: "dropped",
      }),
    });
    expect(wasted.status).toBe(201);
    const { movement } = await jsonBody<{
      movement: { quantity: number; unit: string; type: string };
    }>(wasted);
    expect(movement).toMatchObject({ quantity: -12, unit: "each", type: "waste" });

    // An unknown unit pair is a conflict, never a silent assumption.
    const unknownUnit = await app.request(`${BASE}/waste`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ingredientId: eggs.ingredient.id,
        quantity: 1,
        unit: "pallet",
        reason: "dropped",
      }),
    });
    expect(unknownUnit.status).toBe(409);

    // A signed manual adjustment adds stock back.
    const adjusted = await app.request(`${BASE}/adjustments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ingredientId: eggs.ingredient.id,
        quantity: 30,
        unit: "each",
        reason: "found stock",
      }),
    });
    expect(adjusted.status).toBe(201);

    const stock = await app.request(`${BASE}/stock`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { stock: levels } = await jsonBody<{
      stock: Array<{ name: string; onHand: number; reorderThreshold: number | null }>;
    }>(stock);
    expect(levels.find((row) => row.name === "Eggs")?.onHand).toBe(18);
  });

  it("filters the below-par report", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const flour = await createIngredient(cookie, organization.id, workspace.id, {
      name: "Flour",
      baseUnit: "gram",
    });
    const salt = await createIngredient(cookie, organization.id, workspace.id, {
      name: "Salt",
      baseUnit: "gram",
    });

    await app.request(`${BASE}/adjustments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ingredientId: flour.ingredient.id,
        quantity: 500,
        unit: "gram",
        reason: "opening stock",
      }),
    });

    await app.request(`${BASE}/par-levels`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        levels: [
          { ingredientId: flour.ingredient.id, parQuantity: 1000, reorderThreshold: 400 },
          { ingredientId: salt.ingredient.id, parQuantity: 200, reorderThreshold: 50 },
        ],
      }),
    });

    const belowPar = await app.request(`${BASE}/stock?belowPar=true`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { stock } = await jsonBody<{
      stock: Array<{ name: string; onHand: number }>;
    }>(belowPar);
    // Flour (500) is above its 400 threshold; Salt (0) is below its 50.
    expect(stock.map((row) => row.name)).toEqual(["Salt"]);
    expect(stock[0]?.onHand).toBe(0);
  });
});
