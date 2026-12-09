import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the activity feed endpoint, driven through the full apiV1
 * app so authMiddleware, both tenant middlewares, routing, validation, and
 * error handlers run exactly as production. Audit rows are produced by real
 * catalog mutations through the api, not inserted by hand.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/activity";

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

/** Creates a menu category through the api (writes a catalog_category.created audit row). */
async function createCategory(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
) {
  const response = await app.request("/api/v1/workspace/catalog/categories", {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name }),
  });
  if (response.status !== 201) {
    throw new Error(`category creation failed with status ${response.status}`);
  }
  return jsonBody<{ category: { id: string } }>(response);
}

/** Creates a tax class through the api (writes a tax_class.created audit row). */
async function createTaxClass(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
) {
  const response = await app.request("/api/v1/workspace/catalog/tax-classes", {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name, rate: 825 }),
  });
  if (response.status !== 201) {
    throw new Error(`tax class creation failed with status ${response.status}`);
  }
  return jsonBody<{ taxClass: { id: string } }>(response);
}

/** Adds a plain workspace member (organization membership included) with their own session. */
async function addWorkspaceRoleUser(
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

describe("activity feed tenancy and permissions", () => {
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

  it("rejects an organization member without a workspace membership with 403", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const outsider = await signUp();
    await addOrganizationMember(testDb, {
      organizationId: organization.id,
      userId: outsider.userId,
    });

    const response = await app.request(BASE, {
      headers: {
        cookie: outsider.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
    });

    expect(response.status).toBe(403);
  });
});

describe("GET /workspace/activity", () => {
  it("returns the workspace's audit rows newest first", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const first = await createCategory(
      owner.cookie,
      organization.id,
      workspace.id,
      "Starters",
    );
    const second = await createCategory(
      owner.cookie,
      organization.id,
      workspace.id,
      "Mains",
    );

    const response = await app.request(BASE, {
      headers: { cookie: owner.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ activity: Array<{ entityId: string }> }>(
      response,
    );
    const categoryEntityIds = body.activity
      .filter((row) => row.entityId === first.category.id || row.entityId === second.category.id)
      .map((row) => row.entityId);
    expect(categoryEntityIds).toEqual([
      second.category.id,
      first.category.id,
    ]);
  });

  it("allows a plain workspace member to read the feed", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    await createCategory(owner.cookie, organization.id, workspace.id, "Starters");
    const member = await addWorkspaceRoleUser(organization.id, workspace.id);

    const response = await app.request(BASE, {
      headers: { cookie: member.cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ activity: Array<{ entityType: string }> }>(
      response,
    );
    expect(
      body.activity.some((row) => row.entityType === "catalog_category"),
    ).toBe(true);
  });

  it("filters to a single entity via the query params", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    const category = await createCategory(
      owner.cookie,
      organization.id,
      workspace.id,
      "Starters",
    );
    await createTaxClass(
      owner.cookie,
      organization.id,
      workspace.id,
      "VAT 8.25%",
    );

    const response = await app.request(
      `${BASE}?entityType=catalog_category&entityId=${category.category.id}`,
      {
        headers: {
          cookie: owner.cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
      },
    );

    expect(response.status).toBe(200);
    const body = await jsonBody<{ activity: Array<{ entityId: string }> }>(
      response,
    );
    expect(body.activity).toHaveLength(1);
    expect(body.activity[0]?.entityId).toBe(category.category.id);
  });

  it("paginates with the before cursor", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);
    await createCategory(owner.cookie, organization.id, workspace.id, "Starters");
    await createTaxClass(owner.cookie, organization.id, workspace.id, "VAT 8.25%");
    await createCategory(owner.cookie, organization.id, workspace.id, "Mains");

    const firstPage = await jsonBody<{ activity: Array<{ id: number }> }>(
      await app.request(`${BASE}?limit=2`, {
        headers: {
          cookie: owner.cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
      }),
    );
    const cursor = firstPage.activity[1]?.id;
    if (cursor === undefined) {
      throw new Error("expected two rows on the first page");
    }

    const secondPageResponse = await app.request(`${BASE}?limit=2&before=${cursor}`, {
      headers: {
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
    });

    expect(secondPageResponse.status).toBe(200);
    const secondPage = await jsonBody<{ activity: Array<{ id: number }> }>(
      secondPageResponse,
    );
    expect(secondPage.activity.length).toBeGreaterThan(0);
    expect(secondPage.activity.every((row) => row.id < cursor)).toBe(true);
  });

  it("rejects an invalid limit with 400", async () => {
    const owner = await signUp();
    const { organization, workspace } = await createOrganization(owner.cookie);

    const response = await app.request(`${BASE}?limit=0`, {
      headers: {
        cookie: owner.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
    });

    expect(response.status).toBe(400);
  });
});
