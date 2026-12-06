import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../v1/api/index";
import { testDb } from "./helpers/db";
import {
  createTenant,
  createTenantWithSession,
} from "./helpers/factories";

/**
 * Round-trip tests for the tenancy bundle factories: the rows they create
 * must hang together, and the session bundle's cookie must grant real access
 * through the full api app (auth + both tenant middlewares).
 */
describe("tenant factories", () => {
  it("createTenant wires user, memberships, organization and workspace together", async () => {
    const tenant = await createTenant(testDb);

    expect(tenant.organizationMember.organizationId).toBe(
      tenant.organization.id,
    );
    expect(tenant.organizationMember.userId).toBe(tenant.user.id);
    expect(tenant.organizationMember.role).toBe("owner");
    expect(tenant.workspace.organizationId).toBe(tenant.organization.id);
    expect(tenant.workspaceMember.workspaceId).toBe(tenant.workspace.id);
    expect(tenant.workspaceMember.organizationMemberId).toBe(
      tenant.organizationMember.id,
    );
    expect(tenant.workspaceMember.role).toBe("admin");
  });

  it("createTenantWithSession creates the same bundle through the api", async () => {
    const tenant = await createTenantWithSession(testDb);

    expect(tenant.user.id).toBe(tenant.organizationMember.userId);
    expect(tenant.organizationMember.organizationId).toBe(
      tenant.organization.id,
    );
    expect(tenant.organizationMember.role).toBe("owner");
    expect(tenant.workspace.organizationId).toBe(tenant.organization.id);
    expect(tenant.workspaceMember.organizationMemberId).toBe(
      tenant.organizationMember.id,
    );
    expect(tenant.workspaceMember.role).toBe("admin");
    expect(tenant.cookie).not.toBe("");
  });

  it("createTenantWithSession's cookie grants access to a workspace-scoped route", async () => {
    const tenant = await createTenantWithSession(testDb);

    const response = await apiV1Routes.request(
      "/api/v1/workspace/catalog/categories",
      {
        headers: {
          cookie: tenant.cookie,
          "x-organization-id": tenant.organization.id,
          "x-workspace-id": tenant.workspace.id,
        },
      },
    );

    // the owner passes authMiddleware, both tenant middlewares, and the
    // catalog:read permission check
    expect(response.status).toBe(200);
  });
});
