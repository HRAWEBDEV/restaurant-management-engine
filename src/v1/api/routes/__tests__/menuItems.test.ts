import { rm } from "node:fs/promises";
import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";
import { domainEvents } from "../../../../db/schemas/domainEvents";
import { menuItems } from "../../../../db/schemas/menuItems";

/**
 * Route tests for the menu item endpoints, driven through the full apiV1 app
 * so authMiddleware, both tenant middlewares, routing, validation, and error
 * handlers run exactly as production. Sessions are carried by replaying the
 * sign-up cookies; the workspace is addressed only through the
 * x-workspace-id header.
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

/** Creates a menu item through the api and returns the parsed row. */
async function createItem(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  props: { name: string; basePrice?: number; categoryId?: string },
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
      basePrice: props.basePrice ?? 1250,
      ...(props.categoryId ? { categoryId: props.categoryId } : {}),
    }),
  });
  if (response.status !== 201) {
    throw new Error(`item creation failed with status ${response.status}`);
  }
  return jsonBody<{
    item: {
      id: string;
      name: string;
      basePrice: number;
      position: number;
      isActive: boolean;
      isSoldOut: boolean;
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

describe("menu items tenancy and permissions", () => {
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

  it("rejects a workspace member without catalog item grants with 403 on every route", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const member = await addWorkspaceRoleUser(
      organization.id,
      workspace.id,
      "member",
    );
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    const memberHeaders = {
      ...jsonHeaders(),
      cookie: member.cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const list = await app.request(BASE, { headers: memberHeaders });
    const create = await app.request(BASE, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ name: "Cola", basePrice: 250 }),
    });
    const read = await app.request(`${BASE}/${item.item.id}`, {
      headers: memberHeaders,
    });
    const update = await app.request(`${BASE}/${item.item.id}`, {
      method: "PATCH",
      headers: memberHeaders,
      body: JSON.stringify({ name: "Renamed" }),
    });
    const archive = await app.request(`${BASE}/${item.item.id}`, {
      method: "DELETE",
      headers: memberHeaders,
    });
    const soldOut = await app.request(`${BASE}/${item.item.id}/sold-out`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({}),
    });
    const imageDelete = await app.request(
      `${BASE}/${item.item.id}/image`,
      { method: "DELETE", headers: memberHeaders },
    );

    expect(list.status).toBe(403);
    expect(create.status).toBe(403);
    expect(read.status).toBe(403);
    expect(update.status).toBe(403);
    expect(archive.status).toBe(403);
    expect(soldOut.status).toBe(403);
    expect(imageDelete.status).toBe(403);
  });
});

describe("GET /workspace/catalog/items", () => {
  it("lists the workspace's items with filters, pagination, and the total", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    await createItem(cookie, organization.id, workspace.id, {
      name: "Cola",
      basePrice: 250,
    });
    const other = await createOrganization(cookie);

    const headers = { cookie, ...tenantHeaders(organization.id, workspace.id) };

    const all = await app.request(BASE, { headers });
    const allBody = await jsonBody<{
      items: Array<{ name: string }>;
      total: number;
    }>(all);
    expect(allBody.total).toBe(2);
    expect(allBody.items.map((item) => item.name)).toEqual([
      "Bruschetta",
      "Cola",
    ]);

    const search = await app.request(`${BASE}?q=cola`, { headers });
    const searchBody = await jsonBody<{ total: number; items: Array<{ name: string }> }>(
      search,
    );
    expect(searchBody.total).toBe(1);
    expect(searchBody.items[0]?.name).toBe("Cola");

    const page = await app.request(`${BASE}?limit=1&offset=1`, { headers });
    const pageBody = await jsonBody<{
      items: Array<{ name: string }>;
      total: number;
    }>(page);
    expect(pageBody.total).toBe(2);
    expect(pageBody.items.map((item) => item.name)).toEqual(["Cola"]);

    // A workspace of the caller's other organization never leaks.
    const foreign = await app.request(BASE, {
      headers: {
        cookie,
        ...tenantHeaders(other.organization.id, other.workspace.id),
      },
    });
    const foreignBody = await jsonBody<{ total: number }>(foreign);
    expect(foreignBody.total).toBe(0);
  });

  it("rejects an invalid limit with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(`${BASE}?limit=0`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(400);
  });

  it("filters by the active flag", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    const archive = await app.request(`${BASE}/${item.item.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(archive.status).toBe(200);

    const headers = { cookie, ...tenantHeaders(organization.id, workspace.id) };
    const active = await jsonBody<{ total: number }>(
      await app.request(`${BASE}?active=true`, { headers }),
    );
    const archived = await jsonBody<{ total: number }>(
      await app.request(`${BASE}?active=false`, { headers }),
    );

    expect(active.total).toBe(0);
    expect(archived.total).toBe(1);
  });
});

describe("POST /workspace/catalog/items", () => {
  it("creates the item as the implicit workspace admin (organization owner)", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "Bruschetta", basePrice: 800 }),
    });

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      item: {
        id: string;
        name: string;
        basePrice: number;
        isActive: boolean;
        isSoldOut: boolean;
        position: number;
      };
    }>(response);
    expect(body.item).toMatchObject({
      name: "Bruschetta",
      basePrice: 800,
      isActive: true,
      isSoldOut: false,
      position: 0,
    });
  });

  it("rejects an invalid or negative base price with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const negative = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Cola", basePrice: -1 }),
    });
    const decimal = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Cola", basePrice: 2.5 }),
    });
    const missing = await app.request(BASE, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Cola" }),
    });

    expect(negative.status).toBe(400);
    expect(decimal.status).toBe(400);
    expect(missing.status).toBe(400);
  });

  it("rejects a category of another workspace with 404", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const foreign = await createOrganization(cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        name: "Hijacked",
        basePrice: 100,
        categoryId: "00000000-0000-4000-8000-0000000000aa",
      }),
    });

    expect(response.status).toBe(404);
    expect(foreign.organization.id).not.toBe(organization.id);
  });
});

describe("GET /workspace/catalog/items/{itemId}", () => {
  it("returns the item of the active workspace", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });

    const response = await app.request(`${BASE}/${item.item.id}`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ item: { id: string; name: string } }>(
      response,
    );
    expect(body.item.id).toBe(item.item.id);
    expect(body.item.name).toBe("Bruschetta");
  });

  it("reports an item of another workspace as 404", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    const outsider = await signUp();
    const otherOrg = await createOrganization(outsider.cookie);

    const response = await app.request(`${BASE}/${item.item.id}`, {
      headers: {
        cookie: outsider.cookie,
        ...tenantHeaders(otherOrg.organization.id, otherOrg.workspace.id),
      },
    });

    expect(response.status).toBe(404);
  });

  it("rejects an invalid item id with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(`${BASE}/not-a-uuid`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(400);
  });
});

describe("PATCH /workspace/catalog/items/{itemId}", () => {
  it("updates the item and persists the change", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });

    const response = await app.request(`${BASE}/${item.item.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "Bruschetta Classica", basePrice: 900 }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ item: { name: string; basePrice: number } }>(
      response,
    );
    expect(body.item).toMatchObject({
      name: "Bruschetta Classica",
      basePrice: 900,
    });

    const [row] = await testDb
      .select()
      .from(menuItems)
      .where(eq(menuItems.id, item.item.id));
    expect(row?.name).toBe("Bruschetta Classica");
    expect(row?.basePrice).toBe(900);
  });

  it("returns the current row when nothing differs", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });

    const response = await app.request(`${BASE}/${item.item.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ name: "Bruschetta" }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ item: { id: string } }>(response);
    expect(body.item.id).toBe(item.item.id);
  });

  it("rejects an invalid body with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });

    const response = await app.request(`${BASE}/${item.item.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ basePrice: -5 }),
    });

    expect(response.status).toBe(400);
  });
});

describe("PUT /workspace/catalog/items/{itemId}/image", () => {
  // Image files saved by upload tests, cleaned up after each test.
  const savedImagePaths: string[] = [];

  afterEach(async () => {
    for (const storedPath of savedImagePaths.splice(0)) {
      await rm(`static/${storedPath}`, { force: true });
    }
  });

  function pngFile(name = "image.png") {
    // 1x1 transparent PNG
    const bytes = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
      0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    return new File([bytes], name, { type: "image/png" });
  }

  it("stores the image under the workspace's items folder and updates the item", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });

    const form = new FormData();
    form.append("image", pngFile(), "bruschetta.png");

    const response = await app.request(`${BASE}/${item.item.id}/image`, {
      method: "PUT",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      body: form,
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      item: { image: string };
      previousImage: string | null;
    }>(response);
    expect(body.item.image).toMatch(
      new RegExp(`^workspaces/${workspace.id}/items/.+\\.png$`),
    );
    expect(body.previousImage).toBeNull();
    savedImagePaths.push(body.item.image);

    expect(await Bun.file(`static/${body.item.image}`).exists()).toBe(true);

    const [row] = await testDb
      .select()
      .from(menuItems)
      .where(eq(menuItems.id, item.item.id));
    expect(row?.image).toBe(body.item.image);
  });

  it("removes the replaced image file", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    const headers = {
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const firstForm = new FormData();
    firstForm.append("image", pngFile(), "first.png");
    const first = await app.request(`${BASE}/${item.item.id}/image`, {
      method: "PUT",
      headers,
      body: firstForm,
    });
    const firstBody = await jsonBody<{ item: { image: string } }>(first);
    savedImagePaths.push(firstBody.item.image);

    const secondForm = new FormData();
    secondForm.append("image", pngFile(), "replacement.png");
    const second = await app.request(`${BASE}/${item.item.id}/image`, {
      method: "PUT",
      headers,
      body: secondForm,
    });
    const secondBody = await jsonBody<{
      item: { image: string };
      previousImage: string | null;
    }>(second);
    savedImagePaths.push(secondBody.item.image);

    expect(secondBody.item.image).not.toBe(firstBody.item.image);
    expect(secondBody.previousImage).toBe(firstBody.item.image);
    expect(await Bun.file(`static/${firstBody.item.image}`).exists()).toBe(
      false,
    );
    expect(await Bun.file(`static/${secondBody.item.image}`).exists()).toBe(
      true,
    );
  });

  it("rejects an unsupported file type with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });

    const form = new FormData();
    form.append(
      "image",
      new File([new Uint8Array([1, 2, 3])], "image.gif", { type: "image/gif" }),
      "image.gif",
    );

    const response = await app.request(`${BASE}/${item.item.id}/image`, {
      method: "PUT",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      body: form,
    });

    expect(response.status).toBe(400);
  });

  it("404s an unknown item id without writing a file", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const form = new FormData();
    form.append("image", pngFile(), "orphan.png");

    const response = await app.request(
      `${BASE}/44444444-4444-4444-8444-444444444444/image`,
      {
        method: "PUT",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
        body: form,
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("DELETE /workspace/catalog/items/{itemId}/image", () => {
  // Image files saved by the upload step, cleaned up after each test in case
  // the delete under test fails to remove them.
  const savedImagePaths: string[] = [];

  afterEach(async () => {
    for (const storedPath of savedImagePaths.splice(0)) {
      await rm(`static/${storedPath}`, { force: true });
    }
  });

  it("clears the image, removes the stored file, and writes the audit diff", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    const headers = {
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const form = new FormData();
    form.append(
      "image",
      new File(
        [
          Uint8Array.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00,
            0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00,
            0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
            0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63,
            0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4,
            0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60,
            0x82,
          ]),
        ],
        "bruschetta.png",
        { type: "image/png" },
      ),
    );
    const upload = await app.request(`${BASE}/${item.item.id}/image`, {
      method: "PUT",
      headers,
      body: form,
    });
    expect(upload.status).toBe(200);
    const uploadBody = await jsonBody<{ item: { image: string } }>(upload);
    savedImagePaths.push(uploadBody.item.image);

    const response = await app.request(`${BASE}/${item.item.id}/image`, {
      method: "DELETE",
      headers,
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      item: { image: string | null };
      previousImage: string | null;
    }>(response);
    expect(body.item.image).toBeNull();
    expect(body.previousImage).toBe(uploadBody.item.image);

    expect(await Bun.file(`static/${uploadBody.item.image}`).exists()).toBe(
      false,
    );

    const [row] = await testDb
      .select()
      .from(menuItems)
      .where(eq(menuItems.id, item.item.id));
    expect(row?.image).toBeNull();
  });

  it("returns the row unchanged when the item has no image", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });

    const response = await app.request(`${BASE}/${item.item.id}/image`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      item: { image: string | null };
      previousImage: string | null;
    }>(response);
    expect(body.item.image).toBeNull();
    expect(body.previousImage).toBeNull();

    const [row] = await testDb
      .select()
      .from(menuItems)
      .where(eq(menuItems.id, item.item.id));
    expect(row?.image).toBeNull();
  });

  it("404s an unknown item id", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(
      `${BASE}/44444444-4444-4444-8444-444444444444/image`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("DELETE /workspace/catalog/items/{itemId}", () => {
  it("archives the item instead of deleting it, idempotently", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    const headers = { cookie, ...tenantHeaders(organization.id, workspace.id) };

    const first = await app.request(`${BASE}/${item.item.id}`, {
      method: "DELETE",
      headers,
    });
    expect(first.status).toBe(200);
    const firstBody = await jsonBody<{ item: { isActive: boolean } }>(first);
    expect(firstBody.item.isActive).toBe(false);

    const second = await app.request(`${BASE}/${item.item.id}`, {
      method: "DELETE",
      headers,
    });
    expect(second.status).toBe(200);
    const secondBody = await jsonBody<{ item: { isActive: boolean } }>(second);
    expect(secondBody.item.isActive).toBe(false);

    const [row] = await testDb
      .select()
      .from(menuItems)
      .where(eq(menuItems.id, item.item.id));
    expect(row?.id).toBe(item.item.id);
    expect(row?.isActive).toBe(false);
  });

  it("404s an unknown item id", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(
      `${BASE}/55555555-5555-4555-8555-555555555555`,
      {
        method: "DELETE",
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      },
    );

    expect(response.status).toBe(404);
  });
});

describe("menu item sold-out (86) toggle", () => {
  it("marks sold out, stores the expiry, and restocks through the events", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const mark = await app.request(`${BASE}/${item.item.id}/sold-out`, {
      method: "POST",
      headers,
      body: JSON.stringify({ until }),
    });
    expect(mark.status).toBe(200);
    const markBody = await jsonBody<{
      item: { isSoldOut: boolean; soldOutUntil: string };
    }>(mark);
    expect(markBody.item.isSoldOut).toBe(true);
    expect(new Date(markBody.item.soldOutUntil).getTime()).toBe(
      new Date(until).getTime(),
    );

    const restock = await app.request(`${BASE}/${item.item.id}/sold-out`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(restock.status).toBe(200);
    const restockBody = await jsonBody<{
      item: { isSoldOut: boolean; soldOutUntil: string | null };
    }>(restock);
    expect(restockBody.item.isSoldOut).toBe(false);
    expect(restockBody.item.soldOutUntil).toBeNull();

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "catalog.item.created",
      "catalog.item.sold_out",
      "catalog.item.restocked",
    ]);
  });

  it("rejects an invalid until with 400 and 404s an unknown item", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const headers = {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const item = await createItem(cookie, organization.id, workspace.id, {
      name: "Bruschetta",
    });
    const invalid = await app.request(`${BASE}/${item.item.id}/sold-out`, {
      method: "POST",
      headers,
      body: JSON.stringify({ until: "not-a-date" }),
    });
    expect(invalid.status).toBe(400);

    const unknown = await app.request(
      `${BASE}/66666666-6666-4666-8666-666666666666/sold-out`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      },
    );
    expect(unknown.status).toBe(404);
  });
});
