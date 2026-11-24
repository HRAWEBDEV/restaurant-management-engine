import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the tax class endpoints, driven through the full apiV1 app
 * so authMiddleware, both tenant middlewares, routing, validation, and error
 * handlers run exactly as production. Sessions are carried by replaying the
 * sign-up cookies; the workspace is addressed only through the
 * x-workspace-id header.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/catalog/tax-classes";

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

/** Creates a tax class through the api and returns the parsed row. */
async function createTaxClass(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
  rate = 825,
) {
  const response = await app.request(BASE, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name, rate }),
  });
  if (response.status !== 201) {
    throw new Error(`tax class creation failed with status ${response.status}`);
  }
  return jsonBody<{
    taxClass: { id: string; name: string; rate: number; isDefault: boolean };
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

describe("tax classes tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(BASE);

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("rejects a missing x-organization-id header with 403", async () => {
    const { cookie } = await signUp();
    const { workspace } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      headers: { cookie, "x-workspace-id": workspace.id },
    });

    expect(response.status).toBe(403);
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
    const outsider = await signUp();
    const { organization, workspace } = await createOrganization(outsider.cookie);
    const member = await signUp();
    const own = await createOrganization(member.cookie);

    const response = await app.request(BASE, {
      headers: {
        cookie: member.cookie,
        ...tenantHeaders(own.organization.id, workspace.id),
      },
    });

    expect(response.status).toBe(403);
  });

  it("rejects a workspace member without catalog tax grants with 403 on every route", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const member = await addWorkspaceRoleUser(
      organization.id,
      workspace.id,
      "member",
    );
    const created = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );

    const list = await app.request(BASE, {
      headers: { cookie: member.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const create = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: member.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "VAT 19%", rate: 1900 }),
    });
    const update = await app.request(`${BASE}/${created.taxClass.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: member.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "Hijacked" }),
    });
    const remove = await app.request(`${BASE}/${created.taxClass.id}`, {
      method: "DELETE",
      headers: { cookie: member.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    for (const response of [list, create, update, remove]) {
      expect(response.status).toBe(403);
      const body = await jsonBody<{ message?: string }>(response);
      expect(body.message).toContain("missing permission");
    }
  });
});

describe("GET /workspace/catalog/tax-classes", () => {
  it("lists the workspace's tax classes oldest first for the owner", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const first = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );
    const second = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 5%",
      500,
    );

    const response = await app.request(BASE, {
      headers: { cookie: owner.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      taxClasses: Array<{ id: string; isDefault: boolean }>;
    }>(response);
    expect(body.taxClasses.map((taxClass) => taxClass.id)).toEqual([
      first.taxClass.id,
      second.taxClass.id,
    ]);
    expect(body.taxClasses.map((taxClass) => taxClass.isDefault)).toEqual([
      true,
      false,
    ]);
  });
});

describe("POST /workspace/catalog/tax-classes", () => {
  it("creates the tax class as the implicit workspace admin (organization owner)", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "VAT 8.55%", rate: 855 }),
    });

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      taxClass: {
        workspaceId: string;
        name: string;
        rate: number;
        isDefault: boolean;
      };
    }>(response);
    expect(body.taxClass.workspaceId).toBe(workspace.id);
    expect(body.taxClass.name).toBe("VAT 8.55%");
    expect(body.taxClass.rate).toBe(855);
    // The first class of a workspace becomes the default.
    expect(body.taxClass.isDefault).toBe(true);
  });

  it("rejects an invalid body with 400", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ rate: 825 }),
    });

    expect(response.status).toBe(400);
  });

  it("rejects a negative rate with 400", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "VAT -8.25%", rate: -825 }),
    });

    expect(response.status).toBe(400);
  });

  it("rejects a duplicate name with 409", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    await createTaxClass(owner.cookie, organization.id, workspace.id, "VAT 8.25%");

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "VAT 8.25%", rate: 825 }),
    });

    expect(response.status).toBe(409);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("CONFLICT");
  });
});

describe("PATCH /workspace/catalog/tax-classes/{taxClassId}", () => {
  it("updates the tax class and returns it", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const created = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );

    const response = await app.request(`${BASE}/${created.taxClass.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "Sales Tax 8.55%", rate: 855 }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      taxClass: { name: string; rate: number; isDefault: boolean };
    }>(response);
    expect(body.taxClass.name).toBe("Sales Tax 8.55%");
    expect(body.taxClass.rate).toBe(855);
    expect(body.taxClass.isDefault).toBe(true);
  });

  it("promotes the class and demotes the previous default", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const first = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );
    const second = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 5%",
      500,
    );

    const response = await app.request(`${BASE}/${second.taxClass.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ isDefault: true }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ taxClass: { isDefault: boolean } }>(response);
    expect(body.taxClass.isDefault).toBe(true);

    const list = await app.request(BASE, {
      headers: { cookie: owner.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const listed = await jsonBody<{
      taxClasses: Array<{ id: string; isDefault: boolean }>;
    }>(list);
    expect(
      listed.taxClasses.find(
        (taxClass) => taxClass.id === first.taxClass.id,
      )?.isDefault,
    ).toBe(false);
  });

  it("rejects unsetting the default flag on the default class with 409", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const created = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );

    const response = await app.request(`${BASE}/${created.taxClass.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ isDefault: false }),
    });

    expect(response.status).toBe(409);
  });

  it("reports a tax class of another workspace as not found", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const created = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );
    const otherWorkspace = await app.request("/api/v1/workspaces", {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
      },
      body: JSON.stringify({ organizationId: organization.id, name: `Branch ${nanoid(6)}` }),
    });
    const other = await jsonBody<{ workspace: { id: string } }>(otherWorkspace);

    const response = await app.request(`${BASE}/${created.taxClass.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, other.workspace.id),
      },
      body: JSON.stringify({ name: "Hijacked" }),
    });

    expect(response.status).toBe(404);
  });

  it("rejects renaming to a used name with 409", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    await createTaxClass(owner.cookie, organization.id, workspace.id, "VAT 8.25%");
    const second = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 5%",
      500,
    );

    const response = await app.request(`${BASE}/${second.taxClass.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "VAT 8.25%" }),
    });

    expect(response.status).toBe(409);
  });

  it("rejects an invalid tax class id with 400", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);

    const response = await app.request(`${BASE}/not-a-uuid`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "VAT 8.25%" }),
    });

    expect(response.status).toBe(400);
  });
});

describe("DELETE /workspace/catalog/tax-classes/{taxClassId}", () => {
  it("hard-deletes the tax class", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const created = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );

    const response = await app.request(`${BASE}/${created.taxClass.id}`, {
      method: "DELETE",
      headers: { cookie: owner.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ taxClass: { id: string } }>(response);
    expect(body.taxClass.id).toBe(created.taxClass.id);

    const list = await app.request(BASE, {
      headers: { cookie: owner.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const listed = await jsonBody<{ taxClasses: Array<{ id: string }> }>(list);
    expect(listed.taxClasses).toHaveLength(0);
  });

  it("promotes the oldest remaining class when the default is deleted", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const first = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );
    const second = await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 5%",
      500,
    );

    const response = await app.request(`${BASE}/${first.taxClass.id}`, {
      method: "DELETE",
      headers: { cookie: owner.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);

    const list = await app.request(BASE, {
      headers: { cookie: owner.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    const listed = await jsonBody<{
      taxClasses: Array<{ id: string; isDefault: boolean }>;
    }>(list);
    expect(listed.taxClasses).toHaveLength(1);
    expect(listed.taxClasses[0]).toMatchObject({
      id: second.taxClass.id,
      isDefault: true,
    });
  });

  it("reports an unknown tax class id as not found", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);

    const response = await app.request(
      `${BASE}/00000000-0000-4000-8000-000000000001`,
      {
        method: "DELETE",
        headers: { cookie: owner.cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );

    expect(response.status).toBe(404);
  });
});
