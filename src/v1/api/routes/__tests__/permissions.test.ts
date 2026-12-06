import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import {
  organizationPermissions,
  organizationRoles,
} from "../../../../utils/roles-permissions/organizationPermissions";
import {
  workspacePermissions,
  workspaceRoles,
} from "../../../../utils/roles-permissions/workspacePermissions";

/**
 * Route tests for the permission catalog endpoint, driven through the full
 * apiV1 app so authMiddleware runs exactly as production. The catalog is
 * static, so sessions are only needed to get past the auth guard.
 */

const app = apiV1Routes;

function jsonHeaders() {
  return { "content-type": "application/json" };
}

/** Collects Set-Cookie pairs into a Cookie header for the next request. */
function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

/** Unique sign-up payload; lowercase keeps Better Auth's normalization happy. */
function signUpBody() {
  const id = nanoid(12).replaceAll("-", "").toLowerCase();
  return {
    name: `Test User ${id}`,
    email: `${id}@example.com`,
    password: "supersecret",
    username: `user_${id}`,
    firstName: "Test",
    lastName: "User",
  };
}

/** Signs up through the api and returns the cookie jar for the new session. */
async function signUp() {
  const credentials = signUpBody();
  const response = await app.request("/api/v1/auth/sign-up/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(credentials),
  });
  if (response.status !== 200) {
    throw new Error(`sign up failed with status ${response.status}`);
  }
  return cookieFrom(response);
}

describe("GET /permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request("/api/v1/permissions", {
      method: "GET",
      headers: jsonHeaders(),
    });

    expect(response.status).toBe(401);
    const body = (await response.json()) as { code?: string };
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("returns the permission maps verbatim for a signed-in user", async () => {
    const cookie = await signUp();

    const response = await app.request("/api/v1/permissions", {
      method: "GET",
      headers: { ...jsonHeaders(), cookie },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      levels: {
        organization: { roles: Record<string, readonly string[]> };
        workspace: { roles: Record<string, readonly string[]> };
      };
    };

    // The response must match the source of truth exactly: same role keys,
    // same grants, same order, so clients can trust it as the live catalog.
    expect(body.levels.organization.roles).toEqual(organizationPermissions);
    expect(body.levels.workspace.roles).toEqual(workspacePermissions);
    expect(Object.keys(body.levels.organization.roles).sort()).toEqual(
      [...organizationRoles].sort(),
    );
    expect(Object.keys(body.levels.workspace.roles).sort()).toEqual(
      [...workspaceRoles].sort(),
    );
  });

  it("documents the endpoint in the OpenAPI document", async () => {
    const response = await app.request("/api/v1/doc");
    expect(response.status).toBe(200);
    const doc = (await response.json()) as {
      paths: Record<string, { get?: unknown }>;
    };

    expect(doc.paths["/api/v1/permissions"]?.get).toBeTruthy();
  });
});
