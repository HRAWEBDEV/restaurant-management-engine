import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";
import { kitchenStations } from "../../../../db/schemas/kitchenStations";
import { eq } from "drizzle-orm";

/**
 * Route tests for the kitchen station endpoints, driven through the full
 * apiV1 app so authMiddleware, both tenant middlewares, routing, validation,
 * and error handlers run exactly as production. Sessions are carried by
 * replaying the sign-up cookies; the workspace is addressed only through the
 * x-workspace-id header.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/catalog/stations";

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

/** Creates a station through the api and returns the parsed row. */
async function createStation(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
) {
  const response = await app.request(BASE, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name }),
  });
  if (response.status !== 201) {
    throw new Error(`station creation failed with status ${response.status}`);
  }
  return jsonBody<{
    station: { id: string; name: string; position: number };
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

describe("kitchen stations tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(BASE);

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("rejects a missing x-workspace-id header with 403", async () => {
    const { cookie } = await signUp();
    const { organization } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      headers: { cookie, "x-organization-id": organization.id },
    });

    expect(response.status).toBe(403);
  });

  it("rejects a caller from another organization with 403", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const outsider = await signUp();
    await createOrganization(outsider.cookie);

    const response = await app.request(BASE, {
      headers: {
        cookie: outsider.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
    });

    expect(response.status).toBe(403);
  });

  it("rejects a workspace member without catalog station grants with 403 on every route", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const member = await addWorkspaceRoleUser(
      organization.id,
      workspace.id,
      "member",
    );
    const station = await createStation(
      cookie,
      organization.id,
      workspace.id,
      "Grill",
    );
    const memberHeaders = {
      ...jsonHeaders(),
      cookie: member.cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const list = await app.request(BASE, { headers: memberHeaders });
    const create = await app.request(BASE, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ name: "Fry" }),
    });
    const update = await app.request(`${BASE}/${station.station.id}`, {
      method: "PATCH",
      headers: memberHeaders,
      body: JSON.stringify({ name: "Renamed" }),
    });
    const remove = await app.request(`${BASE}/${station.station.id}`, {
      method: "DELETE",
      headers: memberHeaders,
    });

    expect(list.status).toBe(403);
    expect(create.status).toBe(403);
    expect(update.status).toBe(403);
    expect(remove.status).toBe(403);
  });
});

describe("GET /workspace/catalog/stations", () => {
  it("lists the workspace's stations in position order", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const grill = await createStation(
      cookie,
      organization.id,
      workspace.id,
      "Grill",
    );
    const fry = await createStation(
      cookie,
      organization.id,
      workspace.id,
      "Fry",
    );

    const response = await app.request(BASE, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      stations: Array<{ id: string; position: number }>;
    }>(response);
    expect(body.stations.map((station) => station.id)).toEqual([
      grill.station.id,
      fry.station.id,
    ]);
  });
});

describe("POST /workspace/catalog/stations", () => {
  it("creates the station as the implicit workspace admin (organization owner)", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: { ...jsonHeaders(), cookie, ...tenantHeaders(organization.id, workspace.id) },
      body: JSON.stringify({ name: "Grill" }),
    });

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      station: { id: string; name: string; position: number };
    }>(response);
    expect(body.station.name).toBe("Grill");
    expect(body.station.position).toBe(0);
  });

  it("rejects an invalid body with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: { ...jsonHeaders(), cookie, ...tenantHeaders(organization.id, workspace.id) },
      body: JSON.stringify({ name: "" }),
    });

    expect(response.status).toBe(400);
  });

  it("rejects a duplicate name with 409", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    await createStation(cookie, organization.id, workspace.id, "Grill");

    const response = await app.request(BASE, {
      method: "POST",
      headers: { ...jsonHeaders(), cookie, ...tenantHeaders(organization.id, workspace.id) },
      body: JSON.stringify({ name: "Grill" }),
    });

    expect(response.status).toBe(409);
  });
});

describe("PATCH /workspace/catalog/stations/{stationId}", () => {
  it("renames the station and returns it", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const station = await createStation(
      cookie,
      organization.id,
      workspace.id,
      "Grill",
    );

    const response = await app.request(`${BASE}/${station.station.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders(), cookie, ...tenantHeaders(organization.id, workspace.id) },
      body: JSON.stringify({ name: "Charcoal Grill" }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ station: { name: string } }>(response);
    expect(body.station.name).toBe("Charcoal Grill");
  });

  it("rejects renaming to a used name with 409", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    await createStation(cookie, organization.id, workspace.id, "Grill");
    const fry = await createStation(cookie, organization.id, workspace.id, "Fry");

    const response = await app.request(`${BASE}/${fry.station.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders(), cookie, ...tenantHeaders(organization.id, workspace.id) },
      body: JSON.stringify({ name: "Grill" }),
    });

    expect(response.status).toBe(409);
  });

  it("404s an unknown station id", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(
      `${BASE}/22222222-2222-4222-8222-222222222222`,
      {
        method: "PATCH",
        headers: { ...jsonHeaders(), cookie, ...tenantHeaders(organization.id, workspace.id) },
        body: JSON.stringify({ name: "Renamed" }),
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("DELETE /workspace/catalog/stations/{stationId}", () => {
  it("deletes the station and returns the removed row", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const station = await createStation(
      cookie,
      organization.id,
      workspace.id,
      "Grill",
    );

    const response = await app.request(`${BASE}/${station.station.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ station: { id: string } }>(response);
    expect(body.station.id).toBe(station.station.id);

    const [row] = await testDb
      .select()
      .from(kitchenStations)
      .where(eq(kitchenStations.id, station.station.id));
    expect(row).toBeUndefined();
  });

  it("404s an unknown station id", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(
      `${BASE}/33333333-3333-4333-8333-333333333333`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("PATCH /workspace/catalog/stations/reorder", () => {
  it("rewrites positions from the full ordered list", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const grill = await createStation(
      cookie,
      organization.id,
      workspace.id,
      "Grill",
    );
    const fry = await createStation(
      cookie,
      organization.id,
      workspace.id,
      "Fry",
    );

    const response = await app.request(`${BASE}/reorder`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        stationIds: [fry.station.id, grill.station.id],
      }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      stations: Array<{ id: string; position: number }>;
    }>(response);
    expect(body.stations.map((station) => station.id)).toEqual([
      fry.station.id,
      grill.station.id,
    ]);
    expect(body.stations.map((station) => station.position)).toEqual([0, 1]);
  });

  it("rejects a stale list with 409", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const grill = await createStation(
      cookie,
      organization.id,
      workspace.id,
      "Grill",
    );
    await createStation(cookie, organization.id, workspace.id, "Fry");

    const response = await app.request(`${BASE}/reorder`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ stationIds: [grill.station.id] }),
    });

    expect(response.status).toBe(409);
  });

  it("rejects an invalid body with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(`${BASE}/reorder`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ stationIds: "not-a-list" }),
    });

    expect(response.status).toBe(400);
  });
});
