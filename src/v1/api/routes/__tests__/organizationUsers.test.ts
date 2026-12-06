import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  createTestOrganization,
  createTestUser,
  createTestWorkspace,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the organization-scoped direct user creation endpoint,
 * driven through the full apiV1 app so authMiddleware, tenant middlewares,
 * permission middleware, validation, and error handlers run exactly as
 * production. Sessions are carried by replaying the sign-up cookies.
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
  return {
    userId: body.user.id,
    email: credentials.email,
    cookie: cookieFrom(response),
  };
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
  return jsonBody<{ organization: { id: string } }>(response);
}

/** Creates a user through the api; the tenant header names the org. */
async function createOrganizationUser(
  cookie: string,
  organizationId: string,
  body: Record<string, unknown>,
) {
  return app.request("/api/v1/organization/users", {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      "x-organization-id": organizationId,
    },
    body: JSON.stringify(body),
  });
}

/** Unique created-user payload, mirroring the sign-up shape. */
function createdUserBody(overrides: Record<string, unknown> = {}) {
  const id = nanoid(12).replaceAll("-", "").toLowerCase();
  return {
    name: `Created User ${id}`,
    email: `created_${id}@example.com`,
    password: "created-secret",
    username: `created_${id}`,
    firstName: "Created",
    lastName: "User",
    ...overrides,
  };
}

/** Signs a user in with email and password; returns the response. */
function signIn(email: string, password: string) {
  return app.request("/api/v1/auth/sign-in/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ email, password }),
  });
}

describe("POST /organization/users", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request("/api/v1/organization/users", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(createdUserBody()),
    });

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("creates a user, joins them to the organization, and lets them sign in with the given password", async () => {
    const owner = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);
    const payload = createdUserBody();

    const response = await createOrganizationUser(
      owner.cookie,
      organizationId,
      payload,
    );

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      user: {
        id: string;
        email: string;
        username: string;
        displayUsername: string | null;
        firstName: string;
        lastName: string;
      };
      member: { role: string; addedBy: string | null; organizationId: string };
      workspaceMember: unknown;
    }>(response);
    expect(body.user.email).toBe(payload.email);
    expect(body.user.username).toBe(payload.username);
    expect(body.user.displayUsername).toBe(payload.username);
    expect(body.user.firstName).toBe("Created");
    expect(body.user.lastName).toBe("User");
    expect(body.member.role).toBe("member");
    expect(body.member.addedBy).toBe(owner.userId);
    expect(body.member.organizationId).toBe(organizationId);
    expect(body.workspaceMember).toBeNull();

    // The created user signs in with the password the caller provided.
    const signInResponse = await signIn(payload.email, payload.password);
    expect(signInResponse.status).toBe(200);
    const signInBody = await jsonBody<{ user: { id: string } }>(signInResponse);
    expect(signInBody.user.id).toBe(body.user.id);
  });

  it("joins the created user to the given workspace of the organization", async () => {
    const owner = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);
    const workspace = await createTestWorkspace(
      testDb,
      organizationId,
      owner.userId,
    );
    const payload = createdUserBody({
      workspaceId: workspace.id,
    });

    const response = await createOrganizationUser(
      owner.cookie,
      organizationId,
      payload,
    );

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      workspaceMember: {
        workspaceId: string;
        role: string;
        addedBy: string | null;
      } | null;
    }>(response);
    expect(body.workspaceMember).not.toBeNull();
    expect(body.workspaceMember?.workspaceId).toBe(workspace.id);
    expect(body.workspaceMember?.role).toBe("member");
    expect(body.workspaceMember?.addedBy).toBe(owner.userId);
  });

  it("allows an organization admin to create users", async () => {
    const owner = await signUp();
    const admin = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);
    await addOrganizationMember(testDb, {
      organizationId,
      userId: admin.userId,
      role: "admin",
      addedBy: owner.userId,
    });

    const response = await createOrganizationUser(
      admin.cookie,
      organizationId,
      createdUserBody(),
    );

    expect(response.status).toBe(201);
  });

  it("rejects a plain organization member without organization:user:create with 403", async () => {
    const owner = await signUp();
    const member = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);
    await addOrganizationMember(testDb, {
      organizationId,
      userId: member.userId,
      role: "member",
      addedBy: owner.userId,
    });

    const response = await createOrganizationUser(
      member.cookie,
      organizationId,
      createdUserBody(),
    );

    expect(response.status).toBe(403);
    const body = await jsonBody<{ message?: string }>(response);
    expect(body.message).toContain("organization:user:create");
  });

  it("rejects callers whose x-organization-id organization they are not members of with 403", async () => {
    const owner = await signUp();
    const outsider = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);

    const response = await createOrganizationUser(
      outsider.cookie,
      organizationId,
      createdUserBody(),
    );

    expect(response.status).toBe(403);
  });

  it("rejects requests without the x-organization-id header with 403", async () => {
    const owner = await signUp();
    await createOrganization(owner.cookie);

    const response = await app.request("/api/v1/organization/users", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie: owner.cookie },
      body: JSON.stringify(createdUserBody()),
    });

    expect(response.status).toBe(403);
    const body = await jsonBody<{ message?: string }>(response);
    expect(body.message).toContain("header is missing");
  });

  it("rejects invalid input with 400", async () => {
    const owner = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);

    const response = await createOrganizationUser(
      owner.cookie,
      organizationId,
      createdUserBody({ email: "not-an-email" }),
    );

    expect(response.status).toBe(400);
  });

  it("rejects an email that already belongs to a user with 409", async () => {
    const owner = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);
    const existing = await createTestUser(testDb);
    const payload = createdUserBody({ email: existing.email.toUpperCase() });

    const response = await createOrganizationUser(
      owner.cookie,
      organizationId,
      payload,
    );

    expect(response.status).toBe(409);
    const body = await jsonBody<{ message?: string }>(response);
    expect(body.message).toContain("already exists");
  });

  it("rejects a username that is already taken with 409", async () => {
    const owner = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);
    // Hyphen-free: nanoid can emit hyphens, but the api's username schema
    // rejects them with 400 — this test must exercise the conflict, not the
    // validation.
    const existing = await createTestUser(testDb, {
      username: `taken_${nanoid(10).replaceAll("-", "").toLowerCase()}`,
    });

    const response = await createOrganizationUser(
      owner.cookie,
      organizationId,
      createdUserBody({ username: existing.username }),
    );

    expect(response.status).toBe(409);
    const body = await jsonBody<{ message?: string }>(response);
    expect(body.message).toContain("already taken");
  });

  it("rejects a workspace of another organization with 404", async () => {
    const owner = await signUp();
    const outsider = await createTestUser(testDb);
    const { organization: foreignOrganization } =
      await createTestOrganization(testDb, outsider.id);
    const foreignWorkspace = await createTestWorkspace(
      testDb,
      foreignOrganization.id,
      outsider.id,
    );
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);

    const response = await createOrganizationUser(
      owner.cookie,
      organizationId,
      createdUserBody({ workspaceId: foreignWorkspace.id }),
    );

    expect(response.status).toBe(404);
    const body = await jsonBody<{ message?: string }>(response);
    expect(body.message).toContain("workspace not found");
  });

  it("rejects an unknown workspaceId with 404", async () => {
    const owner = await signUp();
    const {
      organization: { id: organizationId },
    } = await createOrganization(owner.cookie);

    const response = await createOrganizationUser(
      owner.cookie,
      organizationId,
      createdUserBody({
        workspaceId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
      }),
    );

    expect(response.status).toBe(404);
  });

  it("documents workspaceId in the OpenAPI request schema and example", async () => {
    type UserCreationSchema = {
      properties?: { workspaceId?: unknown };
      example?: Record<string, unknown>;
    };
    type UserCreationDoc = {
      paths: Record<
        string,
        { post?: { requestBody?: { content: Record<string, { schema?: UserCreationSchema }> } } }
      >;
    };

    const response = await app.request("/api/v1/doc");
    expect(response.status).toBe(200);
    const doc = await jsonBody<UserCreationDoc>(response);
    const schema =
      doc.paths["/api/v1/organization/users"]?.post?.requestBody?.content[
        "application/json"
      ]?.schema;

    expect(schema?.properties?.workspaceId).toBeTruthy();
    expect(schema?.example?.workspaceId).toBe(
      "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    );
  });
});
