import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
  createTenantWithSession,
  createTestUser,
} from "../../../../db/__tests__/helpers/factories";
import {
  registerChannelSubscribers,
  unregisterChannelSubscribers,
} from "../../../../events/channels";
import {
  countSseWorkspaceClients,
  resetSseRegistry,
} from "../../../../events/sseRegistry";

/**
 * Route tests for the SSE event stream, driven through the full apiV1 app
 * so authMiddleware, both tenant middlewares, routing, validation, and
 * error handlers run exactly as production. Events are produced by real
 * catalog mutations through the api, never inserted by hand.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/events";

function tenantHeaders(organizationId: string, workspaceId: string) {
  return {
    "x-organization-id": organizationId,
    "x-workspace-id": workspaceId,
  };
}

/** Creates a menu category through the api (emits catalog.category.created). */
async function createCategory(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
) {
  const response = await app.request("/api/v1/workspace/catalog/categories", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name }),
  });
  if (response.status !== 201) {
    throw new Error(`category creation failed with status ${response.status}`);
  }
  return (await response.json()) as { category: { id: string } };
}

/**
 * Reads the text/event-stream body until the accumulated text satisfies the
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

describe("SSE event stream tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(BASE);

    expect(response.status).toBe(401);
  });

  it("rejects a missing x-workspace-id header with 403", async () => {
    const tenant = await createTenantWithSession(testDb);

    const response = await app.request(BASE, {
      headers: {
        cookie: tenant.cookie,
        "x-organization-id": tenant.organization.id,
      },
    });

    expect(response.status).toBe(403);
  });

  it("allows a plain workspace member to open the stream", async () => {
    const tenant = await createTenantWithSession(testDb);
    const member = await createTestUser(testDb);
    const membership = await addOrganizationMember(testDb, {
      organizationId: tenant.organization.id,
      userId: member.id,
    });
    await addWorkspaceMember(testDb, {
      workspaceId: tenant.workspace.id,
      organizationMemberId: membership.id,
      organizationId: tenant.organization.id,
      role: "member",
    });

    const response = await app.request(BASE, {
      headers: {
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(
      "text/event-stream",
    );
    await readStreamUntil(response, (text) =>
      text.includes('"connected":true'),
    );
  });
});

describe("GET /workspace/events backlog", () => {
  it("replays the workspace's events after the since cursor, oldest first", async () => {
    const tenant = await createTenantWithSession(testDb);
    await createCategory(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
      "Starters",
    );
    const second = await createCategory(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
      "Mains",
    );

    const response = await app.request(`${BASE}?since=0`, {
      headers: {
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
    });

    expect(response.status).toBe(200);
    const text = await readStreamUntil(
      response,
      (chunk) => (chunk.match(/event: catalog.category.created/g) ?? []).length >= 2,
    );

    const envelopes = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as {
        id: number;
        type: string;
        workspaceId: string;
        payload: Record<string, unknown>;
      })
      .filter((envelope) => envelope.type === "catalog.category.created");

    expect(envelopes.map((envelope) => envelope.id)).toEqual([
      expect.any(Number),
      expect.any(Number),
    ]);
    expect(
      envelopes.every(
        (envelope) => envelope.workspaceId === tenant.workspace.id,
      ),
    ).toBe(true);
    expect(envelopes[1]?.payload).toEqual({
      categoryId: second.category.id,
    });
  });

  it("starts live-only when no cursor is supplied", async () => {
    const tenant = await createTenantWithSession(testDb);
    await createCategory(
      tenant.cookie,
      tenant.organization.id,
      tenant.workspace.id,
      "Before connect",
    );

    const response = await app.request(BASE, {
      headers: {
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
    });

    expect(response.status).toBe(200);
    const text = await readStreamUntil(response, (chunk) =>
      chunk.includes('"connected":true'),
    );

    expect(text).not.toContain("catalog.category.created");
  });
});

describe("GET /workspace/events live fan-out", () => {
  it("streams events committed after the connection opened", async () => {
    registerChannelSubscribers();

    const tenant = await createTenantWithSession(testDb);
    const response = await app.request(BASE, {
      headers: {
        cookie: tenant.cookie,
        ...tenantHeaders(tenant.organization.id, tenant.workspace.id),
      },
    });

    try {
      expect(response.status).toBe(200);

      // The handler registers the client once the stream starts; wait for
      // the registration before firing the mutation.
      const deadline = Date.now() + 5_000;
      while (
        countSseWorkspaceClients(tenant.workspace.id) === 0 &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(countSseWorkspaceClients(tenant.workspace.id)).toBeGreaterThan(0);

      const created = await createCategory(
        tenant.cookie,
        tenant.organization.id,
        tenant.workspace.id,
        "Live category",
      );

      const text = await readStreamUntil(
        response,
        (chunk) =>
          chunk.includes("event: catalog.category.created") &&
          chunk.includes(created.category.id),
      );

      expect(text).toContain(created.category.id);
    } finally {
      unregisterChannelSubscribers();
      resetSseRegistry();
    }
  });
});
