import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../../../db/__tests__/helpers/db";
import { organizationMembers } from "../../../../db/schemas/organizationMembers";
import { workspaces } from "../../../../db/schemas/workspaces";
import { session } from "../../../../../auth-schema";
import { authRoutes } from "../auth";

/**
 * Route tests for /api/v1/auth, driven through the router itself with
 * app.request() — no server, no Supertest. Sign-up/sign-in responses carry
 * the session cookies, which are replayed via the Cookie header.
 */

const app = authRoutes;

function jsonHeaders() {
  return { "content-type": "application/json" };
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

async function signUp(payload = signUpBody()) {
  const response = await app.request("/auth/sign-up/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(payload),
  });
  if (response.status !== 200) {
    throw new Error(`sign up failed with status ${response.status}`);
  }
  return { body: await response.json(), credentials: payload };
}

/** Signs up and returns the session cookie for the new session. */
async function signUpCookie(payload = signUpBody()) {
  const response = await app.request("/auth/sign-up/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(payload),
  });
  if (response.status !== 200) {
    throw new Error(`sign up failed with status ${response.status}`);
  }
  return cookieFrom(response);
}

/** Signs in and returns the session cookie for the new session. */
async function signInCookie(email: string, password: string) {
  const response = await app.request("/auth/sign-in/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ email, password }),
  });
  if (response.status !== 200) {
    throw new Error(`sign in failed with status ${response.status}`);
  }
  return cookieFrom(response);
}

describe("POST /auth/sign-up/email", () => {
  it("creates the user and sets the session cookies", async () => {
    const credentials = signUpBody();

    const response = await app.request("/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(credentials),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      user: { email: string; name: string; firstName: string; lastName: string };
    }>(response);
    expect(body.user.email).toBe(credentials.email);
    expect(body.user.name).toBe(credentials.name);
    expect(body.user.firstName).toBe(credentials.firstName);
    expect(body.user.lastName).toBe(credentials.lastName);
    expect(response.headers.get("set-cookie")).toBeTruthy();
  });

  it("rejects a sign-up without firstName or lastName with 400", async () => {
    const { firstName: _firstName, ...noFirstName } = signUpBody();
    const { lastName: _lastName, ...noLastName } = signUpBody();

    const missingFirstName = await app.request("/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(noFirstName),
    });
    expect(missingFirstName.status).toBe(400);

    const missingLastName = await app.request("/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(noLastName),
    });
    expect(missingLastName.status).toBe(400);
  });

  it("rejects an already-registered email with 422", async () => {
    const { credentials } = await signUp();

    // same email with a different username reaches the email-exists check
    const response = await app.request("/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        ...credentials,
        username: `user_${nanoid(12).replaceAll("-", "").toLowerCase()}`,
      }),
    });

    expect(response.status).toBe(422);
    const body = await jsonBody<{ message?: string }>(response);
    expect(typeof body.message).toBe("string");

    // same username is rejected earlier, with 400
    const sameUsername = await app.request("/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(credentials),
    });
    expect(sameUsername.status).toBe(400);
  });

  it("rejects invalid input with 400", async () => {
    const response = await app.request("/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ ...signUpBody(), password: "short" }),
    });

    expect(response.status).toBe(400);
  });
});

describe("POST /auth/sign-in/email", () => {
  it("signs in with valid credentials and sets the session cookies", async () => {
    const { credentials } = await signUp();

    const response = await app.request("/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: credentials.email,
        password: credentials.password,
      }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ user: { email: string }; token: string }>(
      response,
    );
    expect(body.user.email).toBe(credentials.email);
    expect(typeof body.token).toBe("string");
    expect(response.headers.get("set-cookie")).toBeTruthy();
  });

  it("returns 401 with an error body for a wrong password", async () => {
    const { credentials } = await signUp();

    const response = await app.request("/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: credentials.email,
        password: "wrongpassword",
      }),
    });

    expect(response.status).toBe(401);
    const body = await jsonBody<{ message?: string }>(response);
    expect(typeof body.message).toBe("string");
  });
});

describe("POST /auth/sign-out", () => {
  it("revokes the session and clears the cookies", async () => {
    const signUpResponse = await app.request("/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(signUpBody()),
    });

    const response = await app.request("/auth/sign-out", {
      method: "POST",
      headers: { cookie: cookieFrom(signUpResponse) },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ success: boolean }>(response);
    expect(body.success).toBe(true);
    expect(response.headers.get("set-cookie")).toBeTruthy();
  });
});

describe("POST /auth/change-password", () => {
  it("rejects a request without a session with 401", async () => {
    const response = await app.request("/auth/change-password", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        currentPassword: "supersecret",
        newPassword: "newsupersecret",
      }),
    });

    expect(response.status).toBe(401);
  });

  it("rejects a wrong current password with 401", async () => {
    const credentials = signUpBody();
    const cookie = await signUpCookie(credentials);

    const response = await app.request("/auth/change-password", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie },
      body: JSON.stringify({
        currentPassword: "wrongpassword",
        newPassword: "newsupersecret",
      }),
    });

    expect(response.status).toBe(401);
    const body = await jsonBody<{ message?: string }>(response);
    expect(typeof body.message).toBe("string");
  });

  it("changes the password and only the new one signs in", async () => {
    const credentials = signUpBody();
    const cookie = await signUpCookie(credentials);
    const newPassword = "newsupersecret";

    const response = await app.request("/auth/change-password", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie },
      body: JSON.stringify({
        currentPassword: credentials.password,
        newPassword,
      }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ user: { email: string } }>(response);
    expect(body.user.email).toBe(credentials.email);

    const oldPasswordSignIn = await app.request("/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: credentials.email,
        password: credentials.password,
      }),
    });
    expect(oldPasswordSignIn.status).toBe(401);

    const newPasswordSignIn = await app.request("/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: credentials.email,
        password: newPassword,
      }),
    });
    expect(newPasswordSignIn.status).toBe(200);
  });

  it("rejects a too short new password with 400", async () => {
    const credentials = signUpBody();
    const cookie = await signUpCookie(credentials);

    const response = await app.request("/auth/change-password", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie },
      body: JSON.stringify({
        currentPassword: credentials.password,
        newPassword: "short",
      }),
    });

    expect(response.status).toBe(400);
  });
});

describe("GET /auth/sessions", () => {
  it("rejects a request without a session with 401", async () => {
    const response = await app.request("/auth/sessions");

    expect(response.status).toBe(401);
    const body = await jsonBody<{ message?: string }>(response);
    expect(typeof body.message).toBe("string");
  });

  it("lists the active sessions and marks the current one", async () => {
    const credentials = signUpBody();
    await signUpCookie(credentials);
    const secondCookie = await signInCookie(
      credentials.email,
      credentials.password,
    );

    const response = await app.request("/auth/sessions", {
      headers: { cookie: secondCookie },
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{
      sessions: Array<{
        id: string;
        createdAt: string;
        expiresAt: string;
        ipAddress: string | null;
        userAgent: string | null;
        isCurrent: boolean;
      }>;
    }>(response);
    expect(body.sessions).toHaveLength(2);
    // exactly one current session, and it is the second sign-in's
    const current = body.sessions.filter((session) => session.isCurrent);
    expect(current).toHaveLength(1);
    expect(body.sessions.every((s) => typeof s.id === "string")).toBe(true);
    expect(body.sessions.every((s) => typeof s.expiresAt === "string")).toBe(
      true,
    );
  });

  it("hides expired sessions from the list", async () => {
    const credentials = signUpBody();
    const firstCookie = await signUpCookie(credentials);
    await signInCookie(credentials.email, credentials.password);

    const before = await jsonBody<{
      sessions: Array<{ id: string; isCurrent: boolean }>;
    }>(
      await app.request("/auth/sessions", {
        headers: { cookie: firstCookie },
      }),
    );
    const expiredId = before.sessions.find((session) => !session.isCurrent)?.id;
    expect(expiredId).toBeDefined();

    await testDb
      .update(session)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(session.id, expiredId as string));

    const after = await jsonBody<{ sessions: Array<{ id: string }> }>(
      await app.request("/auth/sessions", {
        headers: { cookie: firstCookie },
      }),
    );
    expect(after.sessions).toHaveLength(1);
    expect(
      after.sessions.some((session) => session.id === expiredId),
    ).toBe(false);
  });
});

describe("POST /auth/sessions/revoke", () => {
  it("rejects a request without a session with 401", async () => {
    const response = await app.request("/auth/sessions/revoke", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ id: "does-not-exist" }),
    });

    expect(response.status).toBe(401);
  });

  it("rejects a body without an id with 400", async () => {
    const cookie = await signUpCookie(signUpBody());

    const response = await app.request("/auth/sessions/revoke", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(400);
  });

  it("returns 404 for an unknown session id", async () => {
    const cookie = await signUpCookie(signUpBody());

    const response = await app.request("/auth/sessions/revoke", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie },
      body: JSON.stringify({ id: "does-not-exist" }),
    });

    expect(response.status).toBe(404);
    const body = await jsonBody<{ message?: string }>(response);
    expect(typeof body.message).toBe("string");
  });

  it("returns 404 for another user's session id", async () => {
    const otherCookie = await signUpCookie(signUpBody());
    const otherSessions = await jsonBody<{
      sessions: Array<{ id: string }>;
    }>(
      await app.request("/auth/sessions", {
        headers: { cookie: otherCookie },
      }),
    );
    const otherSessionId = otherSessions.sessions[0]?.id;
    expect(otherSessionId).toBeDefined();

    const cookie = await signUpCookie(signUpBody());
    const response = await app.request("/auth/sessions/revoke", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie },
      body: JSON.stringify({ id: otherSessionId }),
    });

    expect(response.status).toBe(404);
  });

  it("revokes another session so its cookie stops working", async () => {
    const credentials = signUpBody();
    const firstCookie = await signUpCookie(credentials);
    const secondCookie = await signInCookie(
      credentials.email,
      credentials.password,
    );

    const list = await jsonBody<{
      sessions: Array<{ id: string; isCurrent: boolean }>;
    }>(
      await app.request("/auth/sessions", {
        headers: { cookie: firstCookie },
      }),
    );
    const targetId = list.sessions.find((session) => !session.isCurrent)?.id;
    expect(targetId).toBeDefined();

    const response = await app.request("/auth/sessions/revoke", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie: firstCookie },
      body: JSON.stringify({ id: targetId }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<{ success: boolean }>(response);
    expect(body.success).toBe(true);

    // the revoked session's cookie no longer authenticates
    const revoked = await app.request("/auth/sessions", {
      headers: { cookie: secondCookie },
    });
    expect(revoked.status).toBe(401);

    // the revoking session still works
    const survivor = await app.request("/auth/sessions", {
      headers: { cookie: firstCookie },
    });
    expect(survivor.status).toBe(200);
    const survivorBody = await jsonBody<{ sessions: Array<{ id: string }> }>(
      survivor,
    );
    expect(survivorBody.sessions).toHaveLength(1);
  });

  it("revoking the current session signs the device out", async () => {
    const credentials = signUpBody();
    const cookie = await signUpCookie(credentials);

    const list = await jsonBody<{ sessions: Array<{ id: string }> }>(
      await app.request("/auth/sessions", { headers: { cookie } }),
    );
    const currentId = list.sessions[0]?.id;
    expect(currentId).toBeDefined();

    const response = await app.request("/auth/sessions/revoke", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie },
      body: JSON.stringify({ id: currentId }),
    });

    expect(response.status).toBe(200);

    const after = await app.request("/auth/sessions", {
      headers: { cookie },
    });
    expect(after.status).toBe(401);
  });
});

describe("advisory session model", () => {
  it("never caps sessions: sign-in succeeds past any session count", async () => {
    const credentials = signUpBody();
    await signUpCookie(credentials);
    // sign in well past the previously-discussed cap; every attempt must
    // succeed — session limits are a UI-side advisory concern, not a
    // server-side rejection
    for (let i = 0; i < 6; i++) {
      await signInCookie(credentials.email, credentials.password);
    }

    const list = await jsonBody<{ sessions: Array<{ id: string }> }>(
      await app.request("/auth/sessions", {
        headers: { cookie: await signInCookie(credentials.email, credentials.password) },
      }),
    );
    expect(list.sessions).toHaveLength(8);
  });
});

describe("POST /auth/account", () => {
  it("creates the account, organization, and default workspace in one call", async () => {
    const credentials = signUpBody();

    const response = await app.request("/auth/account", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        user: credentials,
        organization: { name: "Acme Restaurant" },
        workspace: { name: "Downtown" },
      }),
    });

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      user: { id: string; email: string };
      organization: { id: string; name: string };
      workspace: { id: string; name: string; organizationId: string };
    }>(response);
    expect(body.user.email).toBe(credentials.email);
    expect(body.organization.name).toBe("Acme Restaurant");
    expect(body.workspace.name).toBe("Downtown");
    expect(body.workspace.organizationId).toBe(body.organization.id);
    expect(response.headers.get("set-cookie")).toBeTruthy();

    // the route operates on the test database via the shared db instance
    const memberships = await testDb
      .select()
      .from(organizationMembers)
      .where(eq(organizationMembers.organizationId, body.organization.id));
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({
      userId: body.user.id,
      role: "owner",
    });

    const workspaceRows = await testDb
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, body.workspace.id));
    expect(workspaceRows).toHaveLength(1);
  });

  it("rejects invalid organization input with 400", async () => {
    const response = await app.request("/auth/account", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        user: signUpBody(),
        organization: { name: "" },
      }),
    });

    expect(response.status).toBe(400);
  });

  it("defaults the workspace name to the organization name when omitted", async () => {
    const credentials = signUpBody();

    const response = await app.request("/auth/account", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        user: credentials,
        organization: { name: `Acme ${nanoid(6)}` },
      }),
    });

    expect(response.status).toBe(201);
    const body = await jsonBody<{
      organization: { name: string };
      workspace: { name: string; organizationId: string };
    }>(response);
    expect(body.workspace.name).toBe(body.organization.name);
  });

  it("rejects an already-registered email with 422", async () => {
    const { credentials } = await signUp();

    const response = await app.request("/auth/account", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        user: {
          ...credentials,
          username: `user_${nanoid(12).replaceAll("-", "").toLowerCase()}`,
        },
        organization: { name: "Acme Restaurant" },
      }),
    });

    expect(response.status).toBe(422);
    const body = await jsonBody<{ message?: string }>(response);
    expect(typeof body.message).toBe("string");
  });
});
