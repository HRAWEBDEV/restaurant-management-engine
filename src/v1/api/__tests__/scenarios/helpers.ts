import { nanoid } from "nanoid";
import { rm } from "node:fs/promises";
import { apiV1Routes } from "../../index";

/**
 * Shared helpers for the scenario suite: persona journeys that walk the real
 * apiV1 app end to end. Personas sign up through the api (real Better Auth
 * session cookies replayed via the Cookie header) and every workspace-scoped
 * call carries both tenant headers, exactly as production clients do.
 *
 * Scenario tests assert flow-level integration (mount order, permissions
 * across roles, cookies, tenant headers, post-commit events) with light
 * assertions; per-route contracts stay in the colocated route tests.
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

/** Both tenant headers for a workspace-scoped request. */
function tenantHeaders(organizationId: string, workspaceId: string) {
  return {
    "x-organization-id": organizationId,
    "x-workspace-id": workspaceId,
  };
}

/** Unique lowercase id; keeps Better Auth's username normalization happy. */
function uniqueId() {
  return nanoid(12).replaceAll("-", "").toLowerCase();
}

/** Unique sign-up credentials for a new persona. */
function signUpCredentials(overrides: Partial<ReturnType<typeof signUpBodyShape>> = {}) {
  return { ...signUpBodyShape(), ...overrides };
}

function signUpBodyShape() {
  const id = uniqueId();
  return {
    name: `Test User ${id}`,
    email: `${id}@example.com`,
    password: "supersecret",
    username: `user_${id}`,
    firstName: "Test",
    lastName: "User",
  };
}

type Credentials = ReturnType<typeof signUpBodyShape>;

type Persona = {
  user: { id: string };
  credentials: Credentials;
  cookie: string;
};

/** Signs a persona up through the api and returns their session cookie. */
async function signUpPersona(
  overrides: Partial<Credentials> = {},
): Promise<Persona> {
  const credentials = signUpCredentials(overrides);
  const response = await app.request("/api/v1/auth/sign-up/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(credentials),
  });
  if (response.status !== 200) {
    throw new Error(`sign up failed with status ${response.status}`);
  }
  const user = (await jsonBody<{ user: { id: string } }>(response)).user;
  return { user, credentials, cookie: cookieFrom(response) };
}

/** Signs a persona in with email and password; returns the session cookie. */
async function signInPersona(email: string, password: string): Promise<string> {
  const response = await app.request("/api/v1/auth/sign-in/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ email, password }),
  });
  if (response.status !== 200) {
    throw new Error(`sign in failed with status ${response.status}`);
  }
  return cookieFrom(response);
}

type OwnerAccount = {
  user: { id: string };
  credentials: Credentials;
  cookie: string;
  organization: { id: string; name: string; slug: string };
  workspace: {
    id: string;
    name: string;
    organizationId: string;
    currency: string;
    timezone: string;
    businessDayBoundary: string;
  };
};

/**
 * The public onboarding flow: one call signs the owner up and creates the
 * organization with its default workspace, returning the session cookies.
 * Optional money-time settings are written onto the default workspace.
 */
async function createAccountOwner(
  props: {
    organizationName?: string;
    workspaceName?: string;
    workspaceSettings?: {
      currency?: string;
      timezone?: string;
      businessDayBoundary?: string;
    };
  } = {},
): Promise<OwnerAccount> {
  const credentials = signUpCredentials();
  const organizationName = props.organizationName ?? `Acme ${uniqueId()}`;
  const response = await app.request("/api/v1/auth/account", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({
      user: credentials,
      organization: { name: organizationName },
      ...(props.workspaceName || props.workspaceSettings
        ? {
            workspace: {
              ...(props.workspaceName ? { name: props.workspaceName } : {}),
              ...props.workspaceSettings,
            },
          }
        : {}),
    }),
  });
  if (response.status !== 201) {
    throw new Error(`account creation failed with status ${response.status}`);
  }
  const body = await jsonBody<{
    user: { id: string };
    organization: { id: string; name: string; slug: string };
    workspace: {
      id: string;
      name: string;
      organizationId: string;
      currency: string;
      timezone: string;
      businessDayBoundary: string;
    };
  }>(response);
  return {
    user: body.user,
    credentials,
    cookie: cookieFrom(response),
    organization: body.organization,
    workspace: body.workspace,
  };
}

/**
 * The signed-in onboarding variant: creates an organization (and default
 * workspace) for an existing session.
 */
async function createOrganizationAccount(cookie: string) {
  const response = await app.request("/api/v1/organizations/account", {
    method: "POST",
    headers: { ...jsonHeaders(), cookie },
    body: JSON.stringify({
      organization: { name: `Acme ${uniqueId()}` },
    }),
  });
  if (response.status !== 201) {
    throw new Error(
      `organization account creation failed with status ${response.status}`,
    );
  }
  return jsonBody<{
    organization: { id: string; name: string; slug: string };
    workspace: { id: string; name: string; organizationId: string };
  }>(response);
}

/**
 * Creates a workspace through the api; the creator becomes workspace admin.
 * Optional money-time settings are written at create time.
 */
async function createWorkspace(
  cookie: string,
  organizationId: string,
  name: string,
  settings?: {
    currency?: string;
    timezone?: string;
    businessDayBoundary?: string;
  },
) {
  const response = await app.request("/api/v1/workspaces", {
    method: "POST",
    headers: { ...jsonHeaders(), cookie },
    body: JSON.stringify({ organizationId, name, ...settings }),
  });
  if (response.status !== 201) {
    throw new Error(`workspace creation failed with status ${response.status}`);
  }
  return jsonBody<{
    workspace: {
      id: string;
      slug: string;
      currency: string;
      timezone: string;
      businessDayBoundary: string;
    };
  }>(response);
}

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

/**
 * Tracks saved upload paths so a journey can remove its files in afterEach
 * without letting a failed removal fail the test.
 */
function assetTracker() {
  const paths: string[] = [];
  return {
    track(path: string) {
      if (path) {
        paths.push(path);
      }
    },
    async flush() {
      for (const storedPath of paths.splice(0)) {
        await rm(`static/${storedPath}`, { force: true });
      }
    },
  };
}

/**
 * Bounded poll: re-runs producer until isDone passes or the deadline passes,
 * returning the last value either way.
 */
async function pollUntil<T>(
  producer: () => T | Promise<T>,
  isDone: (value: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await producer();
  while (!isDone(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    value = await producer();
  }
  return value;
}

type CapturedWebhookRequest = {
  url: string;
  body: string;
  signature: string | null;
};

type WebhookReceiver = {
  /** The subscription url to point a webhook at. */
  url: string;
  requests: CapturedWebhookRequest[];
  stop: () => void;
};

/**
 * A real local HTTP receiver on an ephemeral port: the delivery worker's
 * actual fetch transport delivers against it during the scenario.
 */
function startWebhookReceiver(): WebhookReceiver {
  const requests: CapturedWebhookRequest[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      return new Promise<Response>((resolve) => {
        void req.text().then((body) => {
          requests.push({
            url: req.url,
            body,
            signature: req.headers.get("x-rm-signature"),
          });
          resolve(new Response(null, { status: 200 }));
        });
      });
    },
  });
  return {
    url: `http://localhost:${server.port}/hook`,
    requests,
    stop: () => server.stop(true),
  };
}

/**
 * Reads a text/event-stream body until the accumulated text satisfies the
 * predicate (or the deadline passes), then cancels the connection.
 */
async function readStreamUntil(
  response: Response,
  predicate: (text: string) => boolean,
  timeoutMs = 5_000,
): Promise<string> {
  if (!response.body) {
    throw new Error("stream body is missing");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = "";

  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ]);
      if (done) {
        break;
      }
      text += decoder.decode(value, { stream: true });
      if (predicate(text)) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  return text;
}

export {
  app,
  assetTracker,
  cookieFrom,
  createAccountOwner,
  createOrganizationAccount,
  createWorkspace,
  jsonBody,
  jsonHeaders,
  pngFile,
  pollUntil,
  readStreamUntil,
  signInPersona,
  signUpPersona,
  startWebhookReceiver,
  tenantHeaders,
  uniqueId,
};
export type { CapturedWebhookRequest, OwnerAccount, Persona, WebhookReceiver };
