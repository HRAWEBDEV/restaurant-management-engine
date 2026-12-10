import { describe, expect, it } from "bun:test";
import { nanoid } from "nanoid";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
  createTenantWithSession,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the inventory endpoints, driven through the full apiV1
 * app so authMiddleware, both tenant middlewares, routing, validation, and
 * error handlers run exactly as production. This file carries the shared
 * tenancy/permission matrix for the whole inventory mount (every inventory
 * route hangs off the same middlewares) plus the ingredient and par-level
 * endpoint behaviors.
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

/** Signs up a fresh user through the api and returns their cookie jar. */
async function signUp() {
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
    throw new Error(`sign up failed with status ${response.status}`);
  }
  const body = await jsonBody<{ user: { id: string } }>(response);
  return { userId: body.user.id, cookie: cookieFrom(response) };
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

/** Adds a plain workspace member (no inventory grants) through their session. */
async function addWorkspaceMemberUser(
  organizationId: string,
  workspaceId: string,
) {
  const user = await signUp();
  const membership = await addOrganizationMember(testDb, {
    organizationId,
    userId: user.userId,
  });
  await addWorkspaceMember(testDb, {
    workspaceId,
    organizationMemberId: membership.id,
    organizationId,
    role: "member",
  });
  return user;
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
    body: JSON.stringify({ name, baseUnit: "gram", costPerBaseUnit: 10 }),
  });
  if (response.status !== 201) {
    throw new Error(`ingredient creation failed with status ${response.status}`);
  }
  return jsonBody<{ ingredient: { id: string; name: string } }>(response);
}

describe("inventory tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(`${BASE}/ingredients`);

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("rejects missing tenant headers with 403", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );

    const noOrg = await app.request(`${BASE}/ingredients`, {
      headers: { cookie, "x-workspace-id": workspace.id },
    });
    const noWorkspace = await app.request(`${BASE}/ingredients`, {
      headers: { cookie, "x-organization-id": organization.id },
    });

    expect(noOrg.status).toBe(403);
    expect(noWorkspace.status).toBe(403);
  });

  it("rejects a caller from another organization with 403", async () => {
    const outsider = await createTenantWithSession(testDb);
    const member = await createTenantWithSession(testDb);

    const response = await app.request(`${BASE}/ingredients`, {
      headers: {
        cookie: member.cookie,
        ...tenantHeaders(
          member.organization.id,
          outsider.workspace.id,
        ),
      },
    });

    expect(response.status).toBe(403);
  });

  it("rejects a workspace member without inventory grants with 403 on every route", async () => {
    const owner = await createTenantWithSession(testDb);
    const { organization, workspace } = owner;
    const member = await addWorkspaceMemberUser(organization.id, workspace.id);
    const ingredient = await createIngredient(
      owner.cookie,
      organization.id,
      workspace.id,
      "Flour",
    );

    const headers = {
      ...jsonHeaders(),
      cookie: member.cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const plainHeaders = {
      cookie: member.cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const requests = [
      app.request(`${BASE}/ingredients`, { headers: plainHeaders }),
      app.request(`${BASE}/ingredients`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Salt", baseUnit: "gram" }),
      }),
      app.request(`${BASE}/ingredients/${ingredient.ingredient.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "Hijacked" }),
      }),
      app.request(`${BASE}/ingredients/${ingredient.ingredient.id}`, {
        method: "DELETE",
        headers: plainHeaders,
      }),
      app.request(`${BASE}/unit-conversions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fromUnit: "kg", toUnit: "gram", factor: 1000 }),
      }),
      app.request(`${BASE}/waste`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ingredientId: ingredient.ingredient.id,
          quantity: 1,
          unit: "gram",
          reason: "nope",
        }),
      }),
      app.request(`${BASE}/adjustments`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ingredientId: ingredient.ingredient.id,
          quantity: 1,
          unit: "gram",
          reason: "nope",
        }),
      }),
      app.request(`${BASE}/purchase-orders`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          supplierId: "00000000-0000-4000-8000-0000000000aa",
          lines: [],
        }),
      }),
      app.request(`${BASE}/recipes`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          menuItemId: "00000000-0000-4000-8000-0000000000ab",
          yieldQty: 1,
          ingredients: [],
        }),
      }),
      app.request(`${BASE}/counts`, {
        method: "POST",
        headers: plainHeaders,
      }),
      app.request(`${BASE}/par-levels`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          levels: [
            {
              ingredientId: ingredient.ingredient.id,
              parQuantity: 1,
              reorderThreshold: 1,
            },
          ],
        }),
      }),
    ];

    for (const request of await Promise.all(requests)) {
      expect(request.status).toBe(403);
      const body = await jsonBody<{ message?: string }>(request);
      expect(body.message).toContain("missing permission");
    }
  });
});

describe("ingredients and par levels", () => {
  it("creates, lists, updates, and deletes through the api", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const created = await app.request(`${BASE}/ingredients`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Flour",
        baseUnit: "gram",
        costPerBaseUnit: 10,
      }),
    });
    expect(created.status).toBe(201);
    const { ingredient } = await jsonBody<{
      ingredient: { id: string; isActive: boolean; baseUnit: string };
    }>(created);
    expect(ingredient.isActive).toBe(true);
    expect(ingredient.baseUnit).toBe("gram");

    const duplicate = await app.request(`${BASE}/ingredients`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Flour", baseUnit: "gram" }),
    });
    expect(duplicate.status).toBe(409);

    const listed = await app.request(`${BASE}/ingredients`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { ingredients } = await jsonBody<{
      ingredients: Array<{ name: string }>;
    }>(listed);
    expect(ingredients.map((row) => row.name)).toEqual(["Flour"]);

    const updated = await app.request(
      `${BASE}/ingredients/${ingredient.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ costPerBaseUnit: 12 }),
      },
    );
    expect(updated.status).toBe(200);
    const { ingredient: renamed } = await jsonBody<{
      ingredient: { costPerBaseUnit: number };
    }>(updated);
    expect(renamed.costPerBaseUnit).toBe(12);

    // Unreferenced: the delete removes the row outright.
    const deleted = await app.request(`${BASE}/ingredients/${ingredient.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(deleted.status).toBe(200);

    const gone = await app.request(`${BASE}/ingredients/${ingredient.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(gone.status).toBe(404);

    // Referenced by a movement: the delete archives instead.
    const second = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Salt",
    );
    await app.request(`${BASE}/waste`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ingredientId: second.ingredient.id,
        quantity: 5,
        unit: "gram",
        reason: "spilled",
      }),
    });
    const archived = await app.request(
      `${BASE}/ingredients/${second.ingredient.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );
    expect(archived.status).toBe(200);
    const { ingredient: archivedRow } = await jsonBody<{
      ingredient: { isActive: boolean };
    }>(archived);
    expect(archivedRow.isActive).toBe(false);
  });

  it("replaces par levels through the api", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const salt = await createIngredient(
      cookie,
      organization.id,
      workspace.id,
      "Salt",
    );

    const replaced = await app.request(`${BASE}/par-levels`, {
      method: "PUT",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        levels: [
          {
            ingredientId: salt.ingredient.id,
            parQuantity: 500,
            reorderThreshold: 100,
          },
        ],
      }),
    });
    expect(replaced.status).toBe(200);

    const listed = await app.request(`${BASE}/par-levels`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const { levels } = await jsonBody<{
      levels: Array<{ ingredientName: string; reorderThreshold: number }>;
    }>(listed);
    expect(levels).toHaveLength(1);
    expect(levels[0]?.ingredientName).toBe("Salt");
    expect(levels[0]?.reorderThreshold).toBe(100);

    const unknown = await app.request(`${BASE}/par-levels`, {
      method: "PUT",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        levels: [
          {
            ingredientId: "00000000-0000-4000-8000-0000000000aa",
            parQuantity: 1,
            reorderThreshold: 1,
          },
        ],
      }),
    });
    expect(unknown.status).toBe(404);
  });
});
