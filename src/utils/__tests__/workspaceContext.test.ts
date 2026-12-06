import { Hono } from "hono";
import { describe, expect, it } from "bun:test";
import type { AuthContext } from "../AuthContext";
import type { OrganizationMember } from "../../db/schemas/organizationMembers";
import type { workspaceRoles } from "../../db/schemas/workspaceMembers";
import { ForbiddenError } from "../ForbiddenError";
import { setContextOrganizationMember } from "../organizationContext";
import {
  getWorkspaceIdHeader,
  getContextWorkspaceId,
  getContextWorkspaceRole,
  requireWorkspaceContext,
  setContextWorkspaceId,
  setContextWorkspaceRole,
} from "../workspaceContext";

type WorkspaceRole = (typeof workspaceRoles)[number];

const role: WorkspaceRole = "admin";

const member = {
  id: "0b3a0d66-6ff2-4d3a-9e2e-1b1ee6f3d001",
  organizationId: "0b3a0d66-6ff2-4d3a-9e2e-1b1ee6f3d002",
  userId: "user_1",
  role: "owner",
} as OrganizationMember;

const workspaceId = "0b3a0d66-6ff2-4d3a-9e2e-1b1ee6f3d003";

const app = new Hono<{ Variables: AuthContext }>();

app.get("/role", (c) => {
  setContextWorkspaceRole(c, role);
  return c.json(getContextWorkspaceRole(c));
});

app.get("/missing-role", (c) => {
  return c.json({ role: getContextWorkspaceRole(c) ?? null });
});

app.get("/workspace-id", (c) => {
  try {
    return c.json({ workspaceId: getWorkspaceIdHeader(c) });
  } catch (error) {
    return c.json({ message: (error as Error).message });
  }
});

app.get("/context", (c) => {
  setContextWorkspaceId(c, workspaceId);
  setContextWorkspaceRole(c, role);
  setContextOrganizationMember(c, member);
  return c.json(requireWorkspaceContext(c));
});

app.get("/unresolved-context", (c) => {
  try {
    requireWorkspaceContext(c);
    return c.json({ resolved: true });
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return error.handle(c);
    }
    throw error;
  }
});

describe("workspaceContext helpers", () => {
  it("return the workspace role set on the context", async () => {
    expect(await (await app.request("/role")).json()).toEqual(role);
  });

  it("return undefined when the workspace role is not set", async () => {
    expect(await (await app.request("/missing-role")).json()).toEqual({
      role: null,
    });
  });

  it("read the workspace id from the request header", async () => {
    const workspaceId = "0b3a0d66-6ff2-4d3a-9e2e-1b1ee6f3d003";
    const response = await app.request("/workspace-id", {
      headers: { "x-workspace-id": workspaceId },
    });
    expect(await response.json()).toEqual({ workspaceId });
  });

  it("reject a missing or invalid workspace id header", async () => {
    expect(await (await app.request("/workspace-id")).json()).toEqual({
      message: "x-workspace-id header is missing",
    });
    expect(
      await (
        await app.request("/workspace-id", {
          headers: { "x-workspace-id": "not-a-uuid" },
        })
      ).json(),
    ).toEqual({
      message: "x-workspace-id header is not a valid workspace id",
    });
  });

  it("requireWorkspaceContext returns the resolved tenant context", async () => {
    expect(await (await app.request("/context")).json()).toEqual({
      workspaceId,
      organizationMember: member,
      workspaceRole: role,
    });
  });

  it("requireWorkspaceContext throws ForbiddenError when the workspace role middleware has not run", async () => {
    const response = await app.request("/unresolved-context");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      message: "workspace context is not resolved",
      code: "FORBIDDEN",
    });
  });
});
