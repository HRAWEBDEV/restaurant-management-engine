import { describe, expect, it } from "bun:test";
import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
  createTenantWithSession,
} from "../../../../db/__tests__/helpers/factories";
import { unitConversions } from "../../../../db/schemas/unitConversions";
import { unitConversionSeedRows } from "../../../../db/seed/unitConversions.data";

/**
 * Route tests for the unit conversion endpoints, driven through the full
 * apiV1 app so authMiddleware, both tenant middlewares, routing, validation,
 * and error handlers run exactly as production. The tenancy/permission
 * matrix shared with the whole inventory mount lives in
 * inventoryIngredients.test.ts; this file carries the conversion endpoints
 * themselves, including the system-conversion bulk add.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/inventory/unit-conversions";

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
  const id = nanoid(12).replaceAll("-", "").toLowerCase();
  const signUpResponse = await app.request("/api/v1/auth/sign-up/email", {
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
  if (signUpResponse.status !== 200) {
    throw new Error(`sign up failed with status ${signUpResponse.status}`);
  }
  const userId = (
    (await jsonBody<{ user: { id: string } }>(signUpResponse)) as {
      user: { id: string };
    }
  ).user.id;

  const membership = await addOrganizationMember(testDb, {
    organizationId,
    userId,
  });
  await addWorkspaceMember(testDb, {
    workspaceId,
    organizationMemberId: membership.id,
    organizationId,
    role: "member",
  });

  return { userId, cookie: cookieFrom(signUpResponse) };
}

describe("unit conversion routes", () => {
  it("rejects the system add without a session with 401", async () => {
    const response = await app.request(`${BASE}/system`, { method: "POST" });

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("rejects the system add with missing tenant headers with 403", async () => {
    const { cookie } = await createTenantWithSession(testDb);

    const response = await app.request(`${BASE}/system`, {
      method: "POST",
      headers: { ...jsonHeaders(), cookie },
    });

    expect(response.status).toBe(403);
  });

  it("rejects the system add for a member without inventory grants with 403", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const member = await addWorkspaceMemberUser(organization.id, workspace.id);

    const response = await app.request(`${BASE}/system`, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: member.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
    });

    expect(response.status).toBe(403);
  });

  it("adds the system conversions and lists them", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const addResponse = await app.request(`${BASE}/system`, {
      method: "POST",
      headers,
    });
    expect(addResponse.status).toBe(200);
    const added = await jsonBody<{
      system: { added: number; skipped: number; total: number };
    }>(addResponse);
    expect(added.system).toEqual({
      added: unitConversionSeedRows.length,
      skipped: 0,
      total: unitConversionSeedRows.length,
    });

    const listResponse = await app.request(BASE, { headers });
    expect(listResponse.status).toBe(200);
    const { conversions } = await jsonBody<{
      conversions: { fromUnit: string; toUnit: string; factor: number }[];
    }>(listResponse);
    expect(conversions).toHaveLength(unitConversionSeedRows.length);
    expect(conversions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fromUnit: "kg", toUnit: "gram", factor: 1000 }),
        expect.objectContaining({ fromUnit: "l", toUnit: "ml", factor: 1000 }),
        expect.objectContaining({ fromUnit: "dozen", toUnit: "each", factor: 12 }),
      ]),
    );
  });

  it("is idempotent across calls", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    await app.request(`${BASE}/system`, { method: "POST", headers });

    const secondResponse = await app.request(`${BASE}/system`, {
      method: "POST",
      headers,
    });
    expect(secondResponse.status).toBe(200);
    const second = await jsonBody<{
      system: { added: number; skipped: number; total: number };
    }>(secondResponse);
    expect(second.system).toEqual({
      added: 0,
      skipped: unitConversionSeedRows.length,
      total: unitConversionSeedRows.length,
    });
  });

  it("never rewrites a pair the workspace already declared", async () => {
    const { cookie, organization, workspace } = await createTenantWithSession(
      testDb,
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const createResponse = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ fromUnit: "kg", toUnit: "gram", factor: 999 }),
    });
    expect(createResponse.status).toBe(201);

    const addResponse = await app.request(`${BASE}/system`, {
      method: "POST",
      headers,
    });
    expect(addResponse.status).toBe(200);
    const added = await jsonBody<{
      system: { added: number; skipped: number; total: number };
    }>(addResponse);
    expect(added.system).toEqual({
      added: unitConversionSeedRows.length - 1,
      skipped: 1,
      total: unitConversionSeedRows.length,
    });

    const rows = await testDb
      .select()
      .from(unitConversions)
      .where(eq(unitConversions.workspaceId, workspace.id));
    const kg = rows.find(
      (conversion) =>
        conversion.fromUnit === "kg" && conversion.toUnit === "gram",
    );
    expect(kg?.factor).toBe(999);
  });
});
