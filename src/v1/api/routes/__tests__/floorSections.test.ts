import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the floor section endpoints, driven through the full
 * apiV1 app so authMiddleware, both tenant middlewares, routing, validation,
 * and error handlers run exactly as production.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/floor/sections";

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

async function createSection(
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
    throw new Error(`section creation failed with status ${response.status}`);
  }
  return jsonBody<{ section: { id: string; name: string; position: number } }>(
    response,
  );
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

describe("floor sections tenancy and permissions", () => {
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

  it("rejects a workspace member without floor grants with 403 on every route", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const member = await addWorkspaceRoleUser(
      organization.id,
      workspace.id,
      "member",
    );
    const section = await createSection(
      cookie,
      organization.id,
      workspace.id,
      "Patio",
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
      body: JSON.stringify({ name: "Main Hall" }),
    });
    const update = await app.request(`${BASE}/${section.section.id}`, {
      method: "PATCH",
      headers: memberHeaders,
      body: JSON.stringify({ name: "Renamed" }),
    });
    const remove = await app.request(`${BASE}/${section.section.id}`, {
      method: "DELETE",
      headers: memberHeaders,
    });

    expect(list.status).toBe(403);
    expect(create.status).toBe(403);
    expect(update.status).toBe(403);
    expect(remove.status).toBe(403);
  });
});

describe("POST /workspace/floor/sections", () => {
  it("creates the section and appends the position", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const first = await createSection(cookie, organization.id, workspace.id, "Main Hall");
    const second = await createSection(cookie, organization.id, workspace.id, "Patio");

    expect(first.section.position).toBe(0);
    expect(second.section.position).toBe(1);
  });

  it("rejects an invalid body with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "" }),
    });

    expect(response.status).toBe(400);
  });

  it("rejects a duplicate name with 409", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    await createSection(cookie, organization.id, workspace.id, "Main Hall");

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "Main Hall" }),
    });

    expect(response.status).toBe(409);
  });
});

describe("PATCH /workspace/floor/sections/{sectionId}", () => {
  it("renames the section", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const section = await createSection(
      cookie,
      organization.id,
      workspace.id,
      "Main Hall",
    );

    const response = await app.request(`${BASE}/${section.section.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "Dining Room" }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ section: { name: string } }>(response);
    expect(body.section.name).toBe("Dining Room");
  });

  it("404s an unknown section id", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(
      `${BASE}/22222222-2222-4222-8222-222222222222`,
      {
        method: "PATCH",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ name: "Renamed" }),
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("DELETE /workspace/floor/sections/{sectionId}", () => {
  it("archives the section (the row stays)", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const section = await createSection(
      cookie,
      organization.id,
      workspace.id,
      "Main Hall",
    );

    const response = await app.request(`${BASE}/${section.section.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ section: { isActive: boolean } }>(response);
    expect(body.section.isActive).toBe(false);

    const list = await app.request(BASE, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const listBody = await jsonBody<{
      sections: Array<{ id: string; isActive: boolean }>;
    }>(list);
    expect(listBody.sections).toHaveLength(1);
    expect(listBody.sections[0]?.isActive).toBe(false);
  });
});
