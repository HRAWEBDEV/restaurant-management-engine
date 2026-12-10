import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the composite POS menu endpoint, driven through the full
 * apiV1 app so authMiddleware, both tenant middlewares, routing, validation,
 * and error handlers run exactly as production. Sessions are carried by
 * replaying the sign-up cookies; the workspace is addressed only through
 * the x-workspace-id header.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/catalog/menu";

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

/** Creates a category through the api and returns its id. */
async function createCategory(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
) {
  const response = await app.request(
    "/api/v1/workspace/catalog/categories",
    {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organizationId, workspaceId),
      },
      body: JSON.stringify({ name }),
    },
  );
  if (response.status !== 201) {
    throw new Error(`category creation failed with status ${response.status}`);
  }
  const body = await jsonBody<{ category: { id: string } }>(response);
  return body.category.id;
}

/** Creates a menu item through the api and returns its id. */
async function createItem(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  props: { name: string; categoryId?: string },
) {
  const response = await app.request("/api/v1/workspace/catalog/items", {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({
      name: props.name,
      basePrice: 900,
      ...(props.categoryId ? { categoryId: props.categoryId } : {}),
    }),
  });
  if (response.status !== 201) {
    throw new Error(`item creation failed with status ${response.status}`);
  }
  const body = await jsonBody<{ item: { id: string } }>(response);
  return body.item.id;
}

describe("GET /workspace/catalog/menu", () => {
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

  it("rejects a workspace member without catalog grants with 403", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const user = await signUp();
    const membership = await addOrganizationMember(testDb, {
      organizationId: organization.id,
      userId: user.userId,
    });
    await addWorkspaceMember(testDb, {
      workspaceId: workspace.id,
      organizationMemberId: membership.id,
      organizationId: organization.id,
      role: "member",
    });

    const response = await app.request(BASE, {
      headers: {
        cookie: user.cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
    });

    expect(response.status).toBe(403);
  });

  it("serves the workspace's live menu and never leaks another workspace's rows", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const mains = await createCategory(
      cookie,
      organization.id,
      workspace.id,
      "Mains",
    );
    await createItem(cookie, organization.id, workspace.id, {
      name: "Cola",
      categoryId: mains,
    });
    const soldOutId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      { name: "Burger", categoryId: mains },
    );
    const soldOut = await app.request(
      `/api/v1/workspace/catalog/items/${soldOutId}/sold-out`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({}),
      },
    );
    expect(soldOut.status).toBe(200);

    // A second organization's rows must never appear.
    const outsider = await signUp();
    await createOrganization(outsider.cookie);

    const response = await app.request(BASE, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      menu: {
        currency: string;
        timezone: string;
        generatedAt: string;
        categories: Array<{
          name: string;
          items: Array<{ name: string; basePrice: number }>;
        }>;
      };
    }>(response);

    expect(body.menu.currency).toBe("USD");
    expect(body.menu.timezone).toBe("UTC");
    expect(new Date(body.menu.generatedAt).toString()).not.toBe("Invalid Date");

    expect(body.menu.categories).toHaveLength(1);
    expect(body.menu.categories[0]?.name).toBe("Mains");
    // The 86'd burger is filtered out of the live menu.
    expect(body.menu.categories[0]?.items.map((item) => item.name)).toEqual([
      "Cola",
    ]);
  });

  it("returns an empty menu for a fresh workspace", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ menu: { categories: Array<unknown> } }>(
      response,
    );
    expect(body.menu.categories).toEqual([]);
  });
});
