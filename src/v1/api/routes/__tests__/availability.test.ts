import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the availability window endpoints, driven through the
 * full apiV1 app so authMiddleware, both tenant middlewares, routing,
 * validation, and error handlers run exactly as production. Sessions are
 * carried by replaying the sign-up cookies; the workspace is addressed only
 * through the x-workspace-id header.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/catalog/items";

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

/** Parses a response body with the shape the test asserts on. */
async function jsonBody<T extends object = Record<string, unknown>>(
  response: Response,
): Promise<T> {
  return (await response.json()) as T;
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
  const body = await jsonBody<{ user: { id: string } }>(response);
  return { userId: body.user.id, cookie: cookieFrom(response) };
}

/** Creates an organization (and default workspace) for the signed in user. */
async function createOrganization(cookie: string) {
  const response = await app.request("/api/v1/organizations/account", {
    method: "POST",
    headers: { ...jsonHeaders(), cookie },
    body: JSON.stringify({
      organization: { name: `Acme ${nanoid(8)}` },
    }),
  });
  if (response.status !== 201) {
    throw new Error(
      `organization creation failed with status ${response.status}`,
    );
  }
  return jsonBody<{
    organization: { id: string };
    workspace: { id: string };
  }>(response);
}

function tenantHeaders(organizationId: string, workspaceId: string) {
  return {
    "x-organization-id": organizationId,
    "x-workspace-id": workspaceId,
  };
}

/** Creates a menu item through the api and returns its id. */
async function createItem(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
) {
  const response = await app.request(
    "/api/v1/workspace/catalog/items",
    {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organizationId, workspaceId),
      },
      body: JSON.stringify({ name, basePrice: 900 }),
    },
  );
  if (response.status !== 201) {
    throw new Error(`item creation failed with status ${response.status}`);
  }
  const body = await jsonBody<{ item: { id: string } }>(response);
  return body.item.id;
}

/** Creates a window through the api and returns the parsed row. */
async function createWindow(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  itemId: string,
) {
  const response = await app.request(`${BASE}/${itemId}/availability`, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({
      daysOfWeek: [1, 2, 3, 4, 5],
      startTime: "11:00",
      endTime: "14:00",
    }),
  });
  if (response.status !== 201) {
    throw new Error(`window creation failed with status ${response.status}`);
  }
  return jsonBody<{
    window: { id: string; startTime: string; endTime: string };
  }>(response);
}

/** Adds an organization member with a workspace role, through their session. */
async function addWorkspaceRoleUser(
  organizationId: string,
  workspaceId: string,
  role: "admin" | "member",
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
    role,
  });
  return user;
}

describe("availability windows tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(
      `${BASE}/00000000-0000-4000-8000-000000000001/availability`,
    );

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("rejects a missing x-workspace-id header with 403", async () => {
    const { cookie } = await signUp();
    const { organization } = await createOrganization(cookie);

    const response = await app.request(
      `${BASE}/00000000-0000-4000-8000-000000000001/availability`,
      { headers: { cookie, "x-organization-id": organization.id } },
    );

    expect(response.status).toBe(403);
  });

  it("rejects a workspace member without catalog availability grants with 403 on every route", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const member = await addWorkspaceRoleUser(
      organization.id,
      workspace.id,
      "member",
    );
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const window = await createWindow(
      cookie,
      organization.id,
      workspace.id,
      itemId,
    );
    const memberHeaders = {
      ...jsonHeaders(),
      cookie: member.cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const itemBase = `${BASE}/${itemId}/availability`;

    const list = await app.request(itemBase, { headers: memberHeaders });
    const create = await app.request(itemBase, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        daysOfWeek: [0],
        startTime: "11:00",
        endTime: "14:00",
      }),
    });
    const remove = await app.request(`${itemBase}/${window.window.id}`, {
      method: "DELETE",
      headers: memberHeaders,
    });

    expect(list.status).toBe(403);
    expect(create.status).toBe(403);
    expect(remove.status).toBe(403);
  });
});

describe("GET /workspace/catalog/items/{itemId}/availability", () => {
  it("lists the item's windows", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    await createWindow(cookie, organization.id, workspace.id, itemId);

    const response = await app.request(`${BASE}/${itemId}/availability`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      windows: Array<{ startTime: string; daysOfWeek: Array<number> }>;
    }>(response);
    expect(body.windows).toHaveLength(1);
    expect(body.windows[0]).toMatchObject({
      startTime: "11:00:00",
      daysOfWeek: [1, 2, 3, 4, 5],
    });
  });

  it("404s an item of another workspace", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const outsider = await signUp();
    const other = await createOrganization(outsider.cookie);

    const response = await app.request(`${BASE}/${itemId}/availability`, {
      headers: {
        cookie: outsider.cookie,
        ...tenantHeaders(other.organization.id, other.workspace.id),
      },
    });

    expect(response.status).toBe(404);
  });
});

describe("POST /workspace/catalog/items/{itemId}/availability", () => {
  it("creates an overnight window and persists it normalized", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );

    const response = await app.request(`${BASE}/${itemId}/availability`, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        daysOfWeek: [5],
        startTime: "22:00",
        endTime: "02:00",
        effectiveFrom: "2026-12-01",
      }),
    });

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      window: { startTime: string; endTime: string; effectiveFrom: string };
    }>(response);
    expect(body.window).toMatchObject({
      startTime: "22:00:00",
      endTime: "02:00:00",
      effectiveFrom: "2026-12-01",
    });
  });

  it("rejects zero-length windows, bad formats, and empty day lists with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const zeroLength = await app.request(`${BASE}/${itemId}/availability`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        daysOfWeek: [1],
        startTime: "11:00",
        endTime: "11:00",
      }),
    });
    const badTime = await app.request(`${BASE}/${itemId}/availability`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        daysOfWeek: [1],
        startTime: "25:00",
        endTime: "14:00",
      }),
    });
    const emptyDays = await app.request(`${BASE}/${itemId}/availability`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        daysOfWeek: [],
        startTime: "11:00",
        endTime: "14:00",
      }),
    });

    expect(zeroLength.status).toBe(400);
    expect(badTime.status).toBe(400);
    expect(emptyDays.status).toBe(400);
  });

  it("404s a foreign item without writing a window", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(
      `${BASE}/11111111-1111-4111-8111-111111111111/availability`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({
          daysOfWeek: [1],
          startTime: "11:00",
          endTime: "14:00",
        }),
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("DELETE /workspace/catalog/items/{itemId}/availability/{windowId}", () => {
  it("deletes the window and 404s a second attempt", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const window = await createWindow(
      cookie,
      organization.id,
      workspace.id,
      itemId,
    );

    const first = await app.request(
      `${BASE}/${itemId}/availability/${window.window.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );
    expect(first.status).toBe(200);

    const second = await app.request(
      `${BASE}/${itemId}/availability/${window.window.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );
    expect(second.status).toBe(404);
  });
});
