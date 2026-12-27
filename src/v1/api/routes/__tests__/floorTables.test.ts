import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the floor table endpoints (grid, CRUD, state machine,
 * layout, merge/split), driven through the full apiV1 app so authMiddleware,
 * both tenant middlewares, routing, validation, and error handlers run
 * exactly as production.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/floor";
const TABLES = `${BASE}/tables`;

function jsonHeaders() {
  return { "content-type": "application/json" };
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

async function jsonBody<T extends object = Record<string, unknown>>(
  response: Response,
): Promise<T> {
  return (await response.json()) as T;
}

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

type TablePayload = {
  table: {
    id: string;
    name: string;
    state: string;
    seatCount: number;
    sectionId: string | null;
    isActive: boolean;
  };
};

async function createTable(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
  body: Record<string, unknown> = {},
) {
  const response = await app.request(TABLES, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name, seatCount: 4, ...body }),
  });
  if (response.status !== 201) {
    throw new Error(`table creation failed with status ${response.status}`);
  }
  return jsonBody<TablePayload>(response);
}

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

describe("floor tables tenancy and permissions", () => {
  it("rejects the grid without a session with 401", async () => {
    const response = await app.request(BASE);

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("rejects a caller from another organization with 403 on the grid", async () => {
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

  it("rejects a workspace member without floor grants on the state machine", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const member = await addWorkspaceRoleUser(
      organization.id,
      workspace.id,
      "member",
    );
    const table = await createTable(cookie, organization.id, workspace.id, "T1");
    const memberHeaders = {
      ...jsonHeaders(),
      cookie: member.cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const seat = await app.request(`${TABLES}/${table.table.id}/seat`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ partySize: 2 }),
    });
    const transition = await app.request(`${TABLES}/${table.table.id}/state`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ to: "seated" }),
    });
    const merge = await app.request(`${TABLES}/${table.table.id}/merge`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ childTableIds: [table.table.id] }),
    });
    const split = await app.request(`${TABLES}/${table.table.id}/split`, {
      method: "POST",
      headers: memberHeaders,
    });
    const restore = await app.request(`${TABLES}/${table.table.id}/restore`, {
      method: "POST",
      headers: memberHeaders,
    });

    expect(seat.status).toBe(403);
    expect(transition.status).toBe(403);
    expect(merge.status).toBe(403);
    expect(split.status).toBe(403);
    expect(restore.status).toBe(403);
  });
});

describe("POST /workspace/floor/tables", () => {
  it("creates a free table", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(TABLES, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "T1", seatCount: 6 }),
    });

    expect(response.status).toBe(201);
    const body = await jsonBody<TablePayload>(response);
    expect(body.table).toMatchObject({ name: "T1", seatCount: 6, state: "free" });
  });

  it("rejects a seat count of 0 with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(TABLES, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "T1", seatCount: 0 }),
    });

    expect(response.status).toBe(400);
  });

  it("rejects a duplicate name with 409", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    await createTable(cookie, organization.id, workspace.id, "T1");

    const response = await app.request(TABLES, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "T1", seatCount: 4 }),
    });

    expect(response.status).toBe(409);
  });
});

describe("table state machine routes", () => {
  it("seats a walk-in party and rejects illegal transitions with 409", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const table = await createTable(cookie, organization.id, workspace.id, "T1");

    const seated = await app.request(`${TABLES}/${table.table.id}/seat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ partySize: 3 }),
    });
    expect(seated.status).toBe(200);
    expect((await jsonBody<TablePayload>(seated)).table.state).toBe("seated");

    const seatedToDirty = await app.request(
      `${TABLES}/${table.table.id}/state`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ to: "dirty" }),
      },
    );
    expect(seatedToDirty.status).toBe(409);
  });

  it("applies a legal transition and requires a walk-out reason", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const table = await createTable(cookie, organization.id, workspace.id, "T1");

    const seated = await app.request(`${TABLES}/${table.table.id}/state`, {
      method: "POST",
      headers,
      body: JSON.stringify({ to: "seated" }),
    });
    expect(seated.status).toBe(200);

    const walkOut = await app.request(`${TABLES}/${table.table.id}/state`, {
      method: "POST",
      headers,
      body: JSON.stringify({ to: "free" }),
    });
    expect(walkOut.status).toBe(409);

    const walkedOut = await app.request(`${TABLES}/${table.table.id}/state`, {
      method: "POST",
      headers,
      body: JSON.stringify({ to: "free", reason: "walk-out" }),
    });
    expect(walkedOut.status).toBe(200);
    expect((await jsonBody<TablePayload>(walkedOut)).table.state).toBe("free");
  });

  it("404s an unknown table on the state route", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(
      `${TABLES}/22222222-2222-4222-8222-222222222222/state`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ to: "seated" }),
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("merge and split routes", () => {
  it("merges children into the parent, hides them from the grid, and splits back", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const parent = await createTable(cookie, organization.id, workspace.id, "T1");
    const child = await createTable(cookie, organization.id, workspace.id, "T2");

    const merged = await app.request(`${TABLES}/${parent.table.id}/merge`, {
      method: "POST",
      headers,
      body: JSON.stringify({ childTableIds: [child.table.id] }),
    });
    expect(merged.status).toBe(200);

    const grid = await jsonBody<{
      sections: Array<{ tables: Array<{ id: string }> }>;
      tables: Array<{ id: string }>;
    }>(
      await app.request(BASE, {
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      }),
    );
    const gridTableIds = [
      ...grid.sections.flatMap((section) => section.tables),
      ...grid.tables,
    ].map((table) => table.id);
    expect(gridTableIds).toEqual([parent.table.id]);

    const split = await app.request(`${TABLES}/${parent.table.id}/split`, {
      method: "POST",
      headers,
    });
    expect(split.status).toBe(200);

    const gridAfter = await jsonBody<{
      sections: Array<{ tables: Array<{ id: string }> }>;
      tables: Array<{ id: string }>;
    }>(
      await app.request(BASE, {
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      }),
    );
    const gridAfterIds = [
      ...gridAfter.sections.flatMap((section) => section.tables),
      ...gridAfter.tables,
    ].map((table) => table.id);
    expect(gridAfterIds.sort()).toEqual(
      [parent.table.id, child.table.id].sort(),
    );
  });

  it("409s a split with nothing merged", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const parent = await createTable(cookie, organization.id, workspace.id, "T1");

    const response = await app.request(`${TABLES}/${parent.table.id}/split`, {
      method: "POST",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(409);
  });
});

describe("PUT /workspace/floor/layout", () => {
  it("bulk-saves positions and 404s an unknown table", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const table = await createTable(cookie, organization.id, workspace.id, "T1");

    const saved = await app.request(`${BASE}/layout`, {
      method: "PUT",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        tables: [{ tableId: table.table.id, posX: 12, posY: 34 }],
      }),
    });
    expect(saved.status).toBe(200);
    const savedBody = await jsonBody<{ tables: Array<{ posX: number }> }>(saved);
    expect(savedBody.tables[0]?.posX).toBe(12);

    const unknown = await app.request(`${BASE}/layout`, {
      method: "PUT",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        tables: [{ tableId: "33333333-3333-4333-8333-333333333333", posX: 1, posY: 2 }],
      }),
    });
    expect(unknown.status).toBe(404);
  });
});

describe("DELETE /workspace/floor/tables/{tableId}", () => {
  it("archives a free table and 409s a busy one", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const free = await createTable(cookie, organization.id, workspace.id, "T1");
    const busy = await createTable(cookie, organization.id, workspace.id, "T2");

    await app.request(`${TABLES}/${busy.table.id}/seat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ partySize: 2 }),
    });

    const blocked = await app.request(`${TABLES}/${busy.table.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(blocked.status).toBe(409);

    const removed = await app.request(`${TABLES}/${free.table.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(removed.status).toBe(200);
    const body = await jsonBody<{ table: { isActive: boolean } }>(removed);
    expect(body.table.isActive).toBe(false);
  });
});

describe("POST /workspace/floor/tables/{tableId}/restore", () => {
  it("restores an archived table and the grid shows it again", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = { cookie, ...tenantHeaders(organization.id, workspace.id) };
    const table = await createTable(cookie, organization.id, workspace.id, "T1");

    await app.request(`${TABLES}/${table.table.id}`, {
      method: "DELETE",
      headers,
    });

    const restored = await app.request(`${TABLES}/${table.table.id}/restore`, {
      method: "POST",
      headers,
    });
    expect(restored.status).toBe(200);
    const body = await jsonBody<TablePayload>(restored);
    expect(body.table.isActive).toBe(true);
    expect(body.table.state).toBe("free");

    const grid = await app.request(BASE, { headers });
    const gridBody = await jsonBody<{ tables: Array<{ id: string }> }>(grid);
    expect(gridBody.tables.map((entry) => entry.id)).toEqual([table.table.id]);
  });

  it("restoring an active table is idempotent", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const table = await createTable(cookie, organization.id, workspace.id, "T1");

    const response = await app.request(`${TABLES}/${table.table.id}/restore`, {
      method: "POST",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ table: { isActive: boolean } }>(response);
    expect(body.table.isActive).toBe(true);
  });

  it("409s a table that was archived while merged", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = { cookie, ...tenantHeaders(organization.id, workspace.id) };
    const parent = await createTable(cookie, organization.id, workspace.id, "T1");
    const child = await createTable(cookie, organization.id, workspace.id, "T2");

    const merged = await app.request(`${TABLES}/${parent.table.id}/merge`, {
      method: "POST",
      headers: { ...jsonHeaders(), ...headers },
      body: JSON.stringify({ childTableIds: [child.table.id] }),
    });
    expect(merged.status).toBe(200);

    // The child is free with nothing merged into it, so archiving succeeds
    // even though it is itself a merged child.
    const archived = await app.request(`${TABLES}/${child.table.id}`, {
      method: "DELETE",
      headers,
    });
    expect(archived.status).toBe(200);

    const restored = await app.request(`${TABLES}/${child.table.id}/restore`, {
      method: "POST",
      headers,
    });
    expect(restored.status).toBe(409);

    // The split is the way out: after it, the restore succeeds.
    await app.request(`${TABLES}/${parent.table.id}/split`, {
      method: "POST",
      headers,
    });
    const afterSplit = await app.request(`${TABLES}/${child.table.id}/restore`, {
      method: "POST",
      headers,
    });
    expect(afterSplit.status).toBe(200);
    const body = await jsonBody<{ table: { isActive: boolean } }>(afterSplit);
    expect(body.table.isActive).toBe(true);
  });

  it("404s an unknown table id", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(
      `${TABLES}/22222222-2222-4222-8222-222222222222/restore`,
      {
        method: "POST",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );

    expect(response.status).toBe(404);
  });
});
