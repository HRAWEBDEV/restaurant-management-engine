import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import { createTenantWithSession } from "../../../../db/__tests__/helpers/factories";
import { menuItems } from "../../../../db/schemas/menuItems";
import { modifierGroups } from "../../../../db/schemas/modifierGroups";
import { modifiers } from "../../../../db/schemas/modifiers";

/**
 * Route tests for recipes (versioned BOMs) and modifier depletion links.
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
    body: JSON.stringify({ name, baseUnit: "gram", costPerBaseUnit: 20 }),
  });
  if (response.status !== 201) {
    throw new Error(`ingredient creation failed with status ${response.status}`);
  }
  return jsonBody<{ ingredient: { id: string } }>(response);
}

async function createMenuItem(workspaceId: string, name: string) {
  const [item] = await testDb
    .insert(menuItems)
    .values({ workspaceId, name, basePrice: 1000 })
    .returning();

  if (!item) {
    throw new Error("menu item was not created");
  }

  return item;
}

describe("recipes", () => {
  it("versions through the api: create, revise, read history", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const item = await createMenuItem(workspace.id, "Burger");
    const beef = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Beef",
    );

    const created = await app.request(`${BASE}/recipes`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        menuItemId: item.id,
        yieldQty: 2,
        ingredients: [
          { ingredientId: beef.ingredient.id, quantity: 150, unit: "gram" },
        ],
      }),
    });
    expect(created.status).toBe(201);
    const { recipe } = await jsonBody<{
      recipe: {
        id: string;
        version: number;
        isCurrent: boolean;
        menuItemName: string;
        lines: Array<{ ingredientName: string; costPerBaseUnit: number }>;
      };
    }>(created);
    expect(recipe.version).toBe(1);
    expect(recipe.isCurrent).toBe(true);
    expect(recipe.menuItemName).toBe("Burger");
    expect(recipe.lines[0]).toMatchObject({
      ingredientName: "Beef",
      costPerBaseUnit: 20,
    });

    // Revising inserts the next version with cloned lines.
    const revised = await app.request(`${BASE}/recipes/${recipe.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ yieldQty: 3 }),
    });
    expect(revised.status).toBe(200);
    const { recipe: version2 } = await jsonBody<{
      recipe: { id: string; version: number; yieldQty: number; lines: Array<unknown> };
    }>(revised);
    expect(version2.version).toBe(2);
    expect(version2.yieldQty).toBe(3);
    expect(version2.lines).toHaveLength(1);

    // History read through the current version's id.
    const history = await app.request(
      `${BASE}/recipes/${version2.id}?version=1`,
      { headers: { cookie, ...tenantHeaders(organization.id, workspace.id) } },
    );
    const { recipe: historyRecipe } = await jsonBody<{
      recipe: { version: number; isCurrent: boolean };
    }>(history);
    expect(historyRecipe.version).toBe(1);
    expect(historyRecipe.isCurrent).toBe(false);

    // List: current-only workspace-wide; full history per item.
    const currentList = await app.request(`${BASE}/recipes`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { recipes: current } = await jsonBody<{
      recipes: Array<{ version: number }>;
    }>(currentList);
    expect(current).toHaveLength(1);

    const itemHistory = await app.request(
      `${BASE}/recipes?menuItemId=${item.id}`,
      { headers: { cookie, ...tenantHeaders(organization.id, workspace.id) } },
    );
    const { recipes: versions } = await jsonBody<{
      recipes: Array<{ version: number }>;
    }>(itemHistory);
    expect(versions.map((row) => row.version)).toEqual([2, 1]);

    // A unit without a conversion is a 409.
    const unknownUnit = await app.request(`${BASE}/recipes`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        menuItemId: item.id,
        variantId: null,
        yieldQty: 1,
        ingredients: [
          { ingredientId: beef.ingredient.id, quantity: 1, unit: "sack" },
        ],
      }),
    });
    expect(unknownUnit.status).toBe(409);
  });
});

describe("modifier depletion links", () => {
  it("replaces and clears a modifier's depletion set", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const [group] = await testDb
      .insert(modifierGroups)
      .values({ workspaceId: workspace.id, name: "Extras" })
      .returning();

    if (!group) {
      throw new Error("modifier group was not created");
    }

    const [modifier] = await testDb
      .insert(modifiers)
      .values({ modifierGroupId: group.id, name: "Extra Cheese", priceDelta: 100 })
      .returning();

    if (!modifier) {
      throw new Error("modifier was not created");
    }
    const cheese = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Cheese",
    );

    const replaced = await app.request(
      `${BASE}/modifiers/${modifier.id}/ingredients`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          links: [
            { ingredientId: cheese.ingredient.id, quantity: 20, unit: "gram" },
          ],
        }),
      },
    );
    expect(replaced.status).toBe(200);
    const { links } = await jsonBody<{
      links: Array<{ ingredientName: string; quantity: number }>;
    }>(replaced);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ ingredientName: "Cheese", quantity: 20 });

    const cleared = await app.request(
      `${BASE}/modifiers/${modifier.id}/ingredients`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ links: [] }),
      },
    );
    expect(cleared.status).toBe(200);
    const { links: clearedLinks } = await jsonBody<{
      links: Array<unknown>;
    }>(cleared);
    expect(clearedLinks).toHaveLength(0);

    // A modifier of another workspace is a 404.
    const other = await createTenantWithSession(testDb);
    const foreign = await app.request(
      `${BASE}/modifiers/${modifier.id}/ingredients`,
      {
        method: "PUT",
        headers: {
          ...jsonHeaders(),
          cookie: other.cookie,
          ...tenantHeaders(other.organization.id, other.workspace.id),
        },
        body: JSON.stringify({ links: [] }),
      },
    );
    expect(foreign.status).toBe(404);
  });
});
