import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import { createTenantWithSession } from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for stock counts: open (one at a time), complete with counted
 * lines, and the variance movements the completion writes.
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
  name: string,
) {
  const response = await app.request(`${BASE}/ingredients`, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name, baseUnit: "gram", costPerBaseUnit: 0 }),
  });
  if (response.status !== 201) {
    throw new Error(`ingredient creation failed with status ${response.status}`);
  }
  return jsonBody<{ ingredient: { id: string; name: string } }>(response);
}

describe("stock counts", () => {
  it("opens, completes, and refuses a second open count", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const flour = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Flour",
    );
    const salt = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Salt",
    );

    // Seed the ledger: flour +1000.
    await app.request(`${BASE}/adjustments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ingredientId: flour.ingredient.id,
        quantity: 1000,
        unit: "gram",
        reason: "opening stock",
      }),
    });

    const opened = await app.request(`${BASE}/counts`, {
      method: "POST",
      headers,
    });
    expect(opened.status).toBe(201);
    const { count } = await jsonBody<{
      count: { id: string; status: string };
    }>(opened);
    expect(count.status).toBe("open");

    const second = await app.request(`${BASE}/counts`, {
      method: "POST",
      headers,
    });
    expect(second.status).toBe(409);

    // Counted 950 against a theoretical 900 (flour got an extra receipt
    // after the opening stock) — wait: theoretical is 1000 here.
    const completed = await app.request(`${BASE}/counts/${count.id}/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        lines: [
          { ingredientId: flour.ingredient.id, quantity: 950, unit: "gram" },
          { ingredientId: salt.ingredient.id, quantity: 0, unit: "gram" },
        ],
      }),
    });
    expect(completed.status).toBe(200);
    const { count: completedCount } = await jsonBody<{
      count: {
        status: string;
        completedAt: string | null;
        lines: Array<{
          ingredientName: string;
          theoretical: number;
          variance: number;
        }>;
      };
    }>(completed);
    expect(completedCount.status).toBe("completed");
    expect(completedCount.completedAt).not.toBeNull();

    const flourLine = completedCount.lines.find(
      (line) => line.ingredientName === "Flour",
    );
    expect(flourLine).toMatchObject({ theoretical: 1000, variance: -50 });
    const saltLine = completedCount.lines.find(
      (line) => line.ingredientName === "Salt",
    );
    expect(saltLine).toMatchObject({ theoretical: 0, variance: 0 });

    // The projection lands on the counted reality.
    const stock = await app.request(`${BASE}/stock`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { stock: levels } = await jsonBody<{
      stock: Array<{ name: string; onHand: number }>;
    }>(stock);
    expect(levels.find((row) => row.name === "Flour")?.onHand).toBe(950);

    // Completing again is a 409; the count is no longer open.
    const again = await app.request(`${BASE}/counts/${count.id}/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        lines: [{ ingredientId: flour.ingredient.id, quantity: 1, unit: "gram" }],
      }),
    });
    expect(again.status).toBe(409);

    // After completion a new count can be opened.
    const reopened = await app.request(`${BASE}/counts`, {
      method: "POST",
      headers,
    });
    expect(reopened.status).toBe(201);

    const listed = await app.request(`${BASE}/counts`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { counts } = await jsonBody<{
      counts: Array<{ status: string }>;
    }>(listed);
    expect(counts.map((row) => row.status).sort()).toEqual([
      "completed",
      "open",
    ]);
  });
});
