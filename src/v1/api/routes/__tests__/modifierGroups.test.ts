import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";
import { eq } from "drizzle-orm";
import { modifierGroups } from "../../../../db/schemas/modifierGroups";
import { modifierGroupNesting } from "../../../../db/schemas/modifierGroupNesting";
import { itemModifierGroups } from "../../../../db/schemas/itemModifierGroups";

/**
 * Route tests for the modifier group endpoints (groups, their modifier
 * options, the nesting graph, and the item attachments), driven through the
 * full apiV1 app so authMiddleware, both tenant middlewares, routing,
 * validation, and error handlers run exactly as production. Sessions are
 * carried by replaying the sign-up cookies; the workspace is addressed only
 * through the x-workspace-id header.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/catalog/modifier-groups";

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

/** Creates a modifier group through the api and returns the parsed row. */
async function createGroup(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  props: {
    name: string;
    minSelects?: number;
    maxSelects?: number | null;
  },
) {
  const response = await app.request(BASE, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({
      name: props.name,
      ...(props.minSelects !== undefined ? { minSelects: props.minSelects } : {}),
      ...(props.maxSelects !== undefined ? { maxSelects: props.maxSelects } : {}),
    }),
  });
  if (response.status !== 201) {
    throw new Error(`group creation failed with status ${response.status}`);
  }
  return jsonBody<{
    modifierGroup: {
      id: string;
      name: string;
      minSelects: number;
      maxSelects: number | null;
    };
  }>(response);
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
    body: JSON.stringify({ name, basePrice: 900 }),
  });
  if (response.status !== 201) {
    throw new Error(`item creation failed with status ${response.status}`);
  }
  const body = await jsonBody<{ item: { id: string } }>(response);
  return body.item.id;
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

describe("modifier groups tenancy and permissions", () => {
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

  it("rejects a workspace member without catalog modifier grants with 403 on every route", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const member = await addWorkspaceRoleUser(
      organization.id,
      workspace.id,
      "member",
    );
    const group = await createGroup(cookie, organization.id, workspace.id, {
      name: "Toppings",
    });
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Burger",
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
      body: JSON.stringify({ name: "Sizes" }),
    });
    const update = await app.request(`${BASE}/${group.modifierGroup.id}`, {
      method: "PATCH",
      headers: memberHeaders,
      body: JSON.stringify({ name: "Renamed" }),
    });
    const archive = await app.request(`${BASE}/${group.modifierGroup.id}`, {
      method: "DELETE",
      headers: memberHeaders,
    });
    const attach = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/modifier-groups`,
      {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ modifierGroupId: group.modifierGroup.id }),
      },
    );

    expect(list.status).toBe(403);
    expect(create.status).toBe(403);
    expect(update.status).toBe(403);
    expect(archive.status).toBe(403);
    expect(attach.status).toBe(403);
  });
});

describe("modifier group management", () => {
  it("lists, creates, updates, and archives groups", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const toppings = await createGroup(cookie, organization.id, workspace.id, {
      name: "Toppings",
      minSelects: 0,
      maxSelects: 5,
    });
    expect(toppings.modifierGroup).toMatchObject({
      minSelects: 0,
      maxSelects: 5,
    });

    const list = await app.request(BASE, { headers });
    const listBody = await jsonBody<{
      modifierGroups: Array<{ id: string }>;
    }>(list);
    expect(listBody.modifierGroups).toHaveLength(1);

    const update = await app.request(`${BASE}/${toppings.modifierGroup.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "Extra Toppings", maxSelects: 3 }),
    });
    expect(update.status).toBe(200);
    const updateBody = await jsonBody<{
      modifierGroup: { name: string; maxSelects: number };
    }>(update);
    expect(updateBody.modifierGroup).toMatchObject({
      name: "Extra Toppings",
      maxSelects: 3,
    });

    const archive = await app.request(`${BASE}/${toppings.modifierGroup.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(archive.status).toBe(200);
    const archiveBody = await jsonBody<{
      modifierGroup: { isActive: boolean };
    }>(archive);
    expect(archiveBody.modifierGroup.isActive).toBe(false);

    const [row] = await testDb
      .select()
      .from(modifierGroups)
      .where(eq(modifierGroups.id, toppings.modifierGroup.id));
    expect(row?.id).toBe(toppings.modifierGroup.id);
  });

  it("rejects duplicate names and min exceeding max with 409, and invalid input with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    await createGroup(cookie, organization.id, workspace.id, {
      name: "Toppings",
    });
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const duplicate = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Toppings" }),
    });
    const rules = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Impossible", minSelects: 3, maxSelects: 2 }),
    });
    const invalid = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Bad", minSelects: -1 }),
    });

    expect(duplicate.status).toBe(409);
    expect(rules.status).toBe(409);
    expect(invalid.status).toBe(400);
  });

  it("404s a group of another workspace", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const group = await createGroup(cookie, organization.id, workspace.id, {
      name: "Toppings",
    });
    const outsider = await signUp();
    const other = await createOrganization(outsider.cookie);

    const response = await app.request(`${BASE}/${group.modifierGroup.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie: outsider.cookie,
        ...tenantHeaders(other.organization.id, other.workspace.id),
      },
      body: JSON.stringify({ name: "Hijacked" }),
    });

    expect(response.status).toBe(404);
  });
});

describe("modifier management", () => {
  it("lists, creates (negative deltas allowed), updates, and archives modifiers", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const group = await createGroup(cookie, organization.id, workspace.id, {
      name: "Toppings",
    });
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };
    const modifiersBase = `${BASE}/${group.modifierGroup.id}/modifiers`;

    const create = await app.request(modifiersBase, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "No Onions", priceDelta: -50 }),
    });
    expect(create.status).toBe(201);

    const list = await app.request(modifiersBase, { headers });
    const listBody = await jsonBody<{
      modifiers: Array<{ id: string; name: string; priceDelta: number }>;
    }>(list);
    expect(listBody.modifiers[0]).toMatchObject({
      name: "No Onions",
      priceDelta: -50,
    });

    const modifierId = listBody.modifiers[0]!.id;
    const update = await app.request(`${modifiersBase}/${modifierId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ priceDelta: -75 }),
    });
    expect(update.status).toBe(200);

    const archive = await app.request(`${modifiersBase}/${modifierId}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(archive.status).toBe(200);
    const archiveBody = await jsonBody<{
      modifier: { isActive: boolean };
    }>(archive);
    expect(archiveBody.modifier.isActive).toBe(false);
  });

  it("rejects a duplicate modifier name with 409 and a foreign group with 404", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const group = await createGroup(cookie, organization.id, workspace.id, {
      name: "Toppings",
    });
    const modifiersBase = `${BASE}/${group.modifierGroup.id}/modifiers`;
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    await app.request(modifiersBase, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Extra Cheese", priceDelta: 100 }),
    });

    const duplicate = await app.request(modifiersBase, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Extra Cheese", priceDelta: 0 }),
    });
    expect(duplicate.status).toBe(409);

    const foreign = await app.request(
      `${BASE}/00000000-0000-4000-8000-0000000000aa/modifiers`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "X", priceDelta: 0 }),
      },
    );
    expect(foreign.status).toBe(404);
  });
});

describe("modifier group nesting", () => {
  it("nests and unnests child groups, enforcing the depth cap", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const a = await createGroup(cookie, organization.id, workspace.id, {
      name: "A",
    });
    const b = await createGroup(cookie, organization.id, workspace.id, {
      name: "B",
    });
    const c = await createGroup(cookie, organization.id, workspace.id, {
      name: "C",
    });
    const d = await createGroup(cookie, organization.id, workspace.id, {
      name: "D",
    });
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    // A -> B -> C is the deepest legal chain.
    const ab = await app.request(`${BASE}/${a.modifierGroup.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ childGroupId: b.modifierGroup.id }),
    });
    expect(ab.status).toBe(201);

    const bc = await app.request(`${BASE}/${b.modifierGroup.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ childGroupId: c.modifierGroup.id }),
    });
    expect(bc.status).toBe(201);

    // D under C would be a four-group chain.
    const cd = await app.request(`${BASE}/${c.modifierGroup.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ childGroupId: d.modifierGroup.id }),
    });
    expect(cd.status).toBe(409);

    // A cycle back to A.
    const cycle = await app.request(`${BASE}/${c.modifierGroup.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ childGroupId: a.modifierGroup.id }),
    });
    expect(cycle.status).toBe(409);

    // Self-nesting.
    const self = await app.request(`${BASE}/${a.modifierGroup.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ childGroupId: a.modifierGroup.id }),
    });
    expect(self.status).toBe(409);

    const children = await app.request(
      `${BASE}/${a.modifierGroup.id}/children`,
      { headers },
    );
    const childrenBody = await jsonBody<{
      children: Array<{ group: { id: string } }>;
    }>(children);
    expect(childrenBody.children.map((child) => child.group.id)).toEqual([
      b.modifierGroup.id,
    ]);

    const detach = await app.request(
      `${BASE}/${a.modifierGroup.id}/children/${b.modifierGroup.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );
    expect(detach.status).toBe(200);

    const [row] = await testDb
      .select()
      .from(modifierGroupNesting)
      .where(
        eq(modifierGroupNesting.parentGroupId, a.modifierGroup.id),
      );
    expect(row).toBeUndefined();
  });
});

describe("item modifier group attachments", () => {
  it("lists, attaches, and detaches groups on an item", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const group = await createGroup(cookie, organization.id, workspace.id, {
      name: "Toppings",
    });
    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Burger",
    );
    const itemBase = `/api/v1/workspace/catalog/items/${itemId}/modifier-groups`;
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const attach = await app.request(itemBase, {
      method: "POST",
      headers,
      body: JSON.stringify({ modifierGroupId: group.modifierGroup.id }),
    });
    expect(attach.status).toBe(201);

    const duplicate = await app.request(itemBase, {
      method: "POST",
      headers,
      body: JSON.stringify({ modifierGroupId: group.modifierGroup.id }),
    });
    expect(duplicate.status).toBe(409);

    const list = await app.request(itemBase, { headers });
    const listBody = await jsonBody<{
      attachments: Array<{
        attachment: { position: number };
        group: { id: string; name: string };
      }>;
    }>(list);
    expect(listBody.attachments[0]?.group.id).toBe(group.modifierGroup.id);
    expect(listBody.attachments[0]?.group.name).toBe("Toppings");

    const detach = await app.request(
      `${itemBase}/${group.modifierGroup.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );
    expect(detach.status).toBe(200);

    const [row] = await testDb
      .select()
      .from(itemModifierGroups)
      .where(eq(itemModifierGroups.menuItemId, itemId));
    expect(row).toBeUndefined();

    const missingDetach = await app.request(
      `${itemBase}/${group.modifierGroup.id}`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );
    expect(missingDetach.status).toBe(404);
  });

  it("404s a foreign item or group on attach", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const group = await createGroup(cookie, organization.id, workspace.id, {
      name: "Toppings",
    });
    const outsider = await signUp();
    const other = await createOrganization(outsider.cookie);

    const foreignItem = await app.request(
      `/api/v1/workspace/catalog/items/00000000-0000-4000-8000-0000000000bb/modifier-groups`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ modifierGroupId: group.modifierGroup.id }),
      },
    );
    expect(foreignItem.status).toBe(404);

    const itemId = await createItem(
      cookie,
      organization.id,
      workspace.id,
      "Burger",
    );
    const foreignGroup = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/modifier-groups`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie: outsider.cookie,
          ...tenantHeaders(other.organization.id, other.workspace.id),
        },
        body: JSON.stringify({ modifierGroupId: group.modifierGroup.id }),
      },
    );
    expect(foreignGroup.status).toBe(404);
  });
});
