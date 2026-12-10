import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";
import { eq } from "drizzle-orm";
import { itemVariants } from "../../../../db/schemas/itemVariants";

/**
 * Route tests for the item variant endpoints, driven through the full apiV1
 * app so authMiddleware, both tenant middlewares, routing, validation, and
 * error handlers run exactly as production. Sessions are carried by
 * replaying the sign-up cookies; the workspace is addressed only through
 * the x-workspace-id header.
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
  const response = await app.request("/api/v1/workspace/catalog/items", {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name, basePrice: 250 }),
  });
  if (response.status !== 201) {
    throw new Error(`item creation failed with status ${response.status}`);
  }
  const body = await jsonBody<{ item: { id: string } }>(response);
  return body.item.id;
}

/** Creates a variant through the api and returns the parsed row. */
async function createVariant(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  itemId: string,
  props: { name: string; priceDelta?: number; isDefault?: boolean },
) {
  const response = await app.request(
    `/api/v1/workspace/catalog/items/${itemId}/variants`,
    {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organizationId, workspaceId),
      },
      body: JSON.stringify({
        name: props.name,
        priceDelta: props.priceDelta ?? 0,
        ...(props.isDefault !== undefined ? { isDefault: props.isDefault } : {}),
      }),
    },
  );
  if (response.status !== 201) {
    throw new Error(`variant creation failed with status ${response.status}`);
  }
  return jsonBody<{
    variant: {
      id: string;
      name: string;
      priceDelta: number;
      isDefault: boolean;
      position: number;
    };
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

describe("item variants tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(
      "/api/v1/workspace/catalog/items/00000000-0000-4000-8000-000000000001/variants",
    );

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("rejects a missing x-workspace-id header with 403", async () => {
    const { cookie } = await signUp();
    const { organization } = await createOrganization(cookie);

    const response = await app.request(
      "/api/v1/workspace/catalog/items/00000000-0000-4000-8000-000000000001/variants",
      { headers: { cookie, "x-organization-id": organization.id } },
    );

    expect(response.status).toBe(403);
  });

  it("rejects a workspace member without catalog item grants with 403 on every route", async () => {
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
    const variant = await createVariant(
      cookie,
      organization.id,
      workspace.id,
      itemId,
      { name: "Regular" },
    );
    const memberHeaders = {
      ...jsonHeaders(),
      cookie: member.cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const base = `/api/v1/workspace/catalog/items/${itemId}/variants`;

    const list = await app.request(base, { headers: memberHeaders });
    const create = await app.request(base, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ name: "Large", priceDelta: 200 }),
    });
    const update = await app.request(`${base}/${variant.variant.id}`, {
      method: "PATCH",
      headers: memberHeaders,
      body: JSON.stringify({ name: "Renamed" }),
    });
    const remove = await app.request(`${base}/${variant.variant.id}`, {
      method: "DELETE",
      headers: memberHeaders,
    });

    expect(list.status).toBe(403);
    expect(create.status).toBe(403);
    expect(update.status).toBe(403);
    expect(remove.status).toBe(403);
  });
});

describe("GET /workspace/catalog/items/{itemId}/variants", () => {
  it("lists the item's variants, position ordered", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const regular = await createVariant(
      cookie,
      organization.id,
      workspace.id,
      itemId,
      { name: "Regular" },
    );
    const large = await createVariant(
      cookie,
      organization.id,
      workspace.id,
      itemId,
      { name: "Large", priceDelta: 200 },
    );

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      { headers: { cookie, ...tenantHeaders(organization.id, workspace.id) } },
    );

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      variants: Array<{ id: string; isDefault: boolean }>;
    }>(response);
    expect(body.variants.map((variant) => variant.id)).toEqual([
      regular.variant.id,
      large.variant.id,
    ]);
    expect(body.variants[0]?.isDefault).toBe(true);
    expect(body.variants[1]?.isDefault).toBe(false);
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

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      {
        headers: {
          cookie: outsider.cookie,
          ...tenantHeaders(other.organization.id, other.workspace.id),
        },
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("POST /workspace/catalog/items/{itemId}/variants", () => {
  it("creates the first variant as the default and accepts negative deltas", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ name: "No Ice", priceDelta: -50 }),
      },
    );

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      variant: { name: string; priceDelta: number; isDefault: boolean };
    }>(response);
    expect(body.variant).toMatchObject({
      name: "No Ice",
      priceDelta: -50,
      isDefault: true,
    });
  });

  it("promotes an explicit default and demotes the previous one", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const regular = await createVariant(
      cookie,
      organization.id,
      workspace.id,
      itemId,
      { name: "Regular" },
    );

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({
          name: "Large",
          priceDelta: 200,
          isDefault: true,
        }),
      },
    );

    expect(response.status).toBe(201);
    const body = await jsonBody<{ variant: { isDefault: boolean } }>(response);
    expect(body.variant.isDefault).toBe(true);

    const [demoted] = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.id, regular.variant.id));
    expect(demoted?.isDefault).toBe(false);
  });

  it("rejects a duplicate name with 409 and an invalid body with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    await createVariant(cookie, organization.id, workspace.id, itemId, {
      name: "Large",
    });
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const duplicate = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Large", priceDelta: 0 }),
      },
    );
    const invalid = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Large", priceDelta: 2.5 }),
      },
    );

    expect(duplicate.status).toBe(409);
    expect(invalid.status).toBe(400);
  });

  it("404s an item of another workspace", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const outsider = await signUp();
    const other = await createOrganization(outsider.cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie: outsider.cookie,
          ...tenantHeaders(other.organization.id, other.workspace.id),
        },
        body: JSON.stringify({ name: "Large", priceDelta: 0 }),
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("PATCH /workspace/catalog/items/{itemId}/variants/{variantId}", () => {
  it("updates the variant and returns it", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const variant = await createVariant(
      cookie,
      organization.id,
      workspace.id,
      itemId,
      { name: "Large", priceDelta: 200 },
    );

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants/${variant.variant.id}`,
      {
        method: "PATCH",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ name: "Extra Large", priceDelta: 400 }),
      },
    );

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      variant: { name: string; priceDelta: number };
    }>(response);
    expect(body.variant).toMatchObject({ name: "Extra Large", priceDelta: 400 });
  });

  it("rejects unsetting the default on the current default with 409", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const regular = await createVariant(
      cookie,
      organization.id,
      workspace.id,
      itemId,
      { name: "Regular" },
    );

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants/${regular.variant.id}`,
      {
        method: "PATCH",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ isDefault: false }),
      },
    );

    expect(response.status).toBe(409);
  });

  it("404s a variant of another item", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const variant = await createVariant(
      cookie,
      organization.id,
      workspace.id,
      itemId,
      { name: "Regular" },
    );
    const otherItemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Fanta",
    );

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${otherItemId}/variants/${variant.variant.id}`,
      {
        method: "PATCH",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ name: "Hijacked" }),
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("DELETE /workspace/catalog/items/{itemId}/variants/{variantId}", () => {
  it("deletes the variant and promotes the oldest remaining as default", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );
    const regular = await createVariant(
      cookie,
      organization.id,
      workspace.id,
      itemId,
      { name: "Regular" },
    );
    await createVariant(cookie, organization.id, workspace.id, itemId, {
      name: "Large",
      priceDelta: 200,
    });

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants/${regular.variant.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );

    expect(response.status).toBe(200);
    const body = await jsonBody<{ variant: { id: string } }>(response);
    expect(body.variant.id).toBe(regular.variant.id);

    const remaining = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.menuItemId, itemId));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.isDefault).toBe(true);
    expect(remaining[0]?.name).toBe("Large");
  });

  it("404s an unknown variant id", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Cola",
    );

    const response = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants/77777777-7777-4777-8777-777777777777`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );

    expect(response.status).toBe(404);
  });
});
