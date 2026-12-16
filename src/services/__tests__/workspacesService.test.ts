import { eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
  createTestOrganization,
  createTestUser,
  createTestWorkspace,
} from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { workspaceMembers } from "../../db/schemas/workspaceMembers";
import { workspaces } from "../../db/schemas/workspaces";
import { WorkspacesService } from "../workspacesService";

const workspacesService = new WorkspacesService(testDb);

describe("WorkspacesService.createWorkspace", () => {
  it("creates the workspace, adds the creator as admin, and writes the audit row", async () => {
    const owner = await createTestUser(testDb, { name: "Hamid" });
    const { organization } = await createTestOrganization(testDb, owner.id);

    const { workspace } = await workspacesService.createWorkspace({
      organizationId: organization.id,
      userId: owner.id,
      name: "Downtown",
    });

    if (!workspace) {
      throw new Error("workspace was not created");
    }

    expect(workspace.slug).toMatch(/^downtown-/);
    expect(workspace.minorUnits).toBe(2);

    const memberships = await testDb
      .select()
      .from(workspaceMembers)
      .where(eq(workspaceMembers.workspaceId, workspace.id));
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({
      role: "admin",
      addedBy: owner.id,
    });

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.workspaceId, workspace.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: "created",
      entityType: "workspace",
      actorLabel: "Hamid",
    });
  });

  it("creates the workspace with explicit money-time settings", async () => {
    const owner = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);

    const { workspace } = await workspacesService.createWorkspace({
      organizationId: organization.id,
      userId: owner.id,
      name: "Branch",
      currency: "EUR",
      timezone: "Europe/Berlin",
      businessDayBoundary: "05:00",
    });

    if (!workspace) {
      throw new Error("workspace was not created");
    }

    expect(workspace.currency).toBe("EUR");
    expect(workspace.timezone).toBe("Europe/Berlin");
    expect(workspace.businessDayBoundary).toBe("05:00");
    expect(workspace.minorUnits).toBe(2);
  });

  it("falls back to the column defaults when no money-time settings are given", async () => {
    const owner = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);

    const { workspace } = await workspacesService.createWorkspace({
      organizationId: organization.id,
      userId: owner.id,
      name: "Default Settings",
    });

    if (!workspace) {
      throw new Error("workspace was not created");
    }

    expect(workspace.currency).toBe("USD");
    expect(workspace.timezone).toBe("UTC");
    expect(workspace.businessDayBoundary).toBe("00:00");
  });

  it("returns null when the caller is not an organization member", async () => {
    const owner = await createTestUser(testDb);
    const outsider = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);

    const { workspace } = await workspacesService.createWorkspace({
      organizationId: organization.id,
      userId: outsider.id,
      name: "Hijacked",
    });

    expect(workspace).toBeNull();
  });
});

describe("WorkspacesService.getWorkspaces", () => {
  it("lists workspaces of the caller's organizations with membership context", async () => {
    const owner = await createTestUser(testDb);
    const other = await createTestUser(testDb);
    const own = await createTestOrganization(testDb, owner.id);
    const theirs = await createTestOrganization(testDb, other.id);
    const first = await createTestWorkspace(testDb, own.organization.id, owner.id);
    const second = await createTestWorkspace(testDb, own.organization.id, owner.id);
    await createTestWorkspace(testDb, theirs.organization.id, other.id);

    const { workspaces: list } = await workspacesService.getWorkspaces({
      filters: { userId: owner.id },
    });

    const ownItems = list.filter(
      (item) => item.workspace.organizationId === own.organization.id,
    );
    expect(ownItems).toHaveLength(2);
    expect(ownItems.map((item) => item.workspace.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(ownItems[0]?.member.id).toBe(own.membership.id);
  });

  it("lists workspaces the owner has no workspace membership for", async () => {
    const owner = await createTestUser(testDb);
    const creator = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);
    await addOrganizationMember(testDb, {
      organizationId: organization.id,
      userId: creator.id,
      role: "admin",
      addedBy: owner.id,
    });
    const created = await createTestWorkspace(
      testDb,
      organization.id,
      creator.id,
    );

    const { workspaces: list } = await workspacesService.getWorkspaces({
      filters: { userId: owner.id },
    });

    expect(list.map((item) => item.workspace.id)).toEqual([created.id]);
    expect(list[0]?.member.role).toBe("owner");
  });

  it("excludes workspaces of plain organization members without a workspace membership", async () => {
    const owner = await createTestUser(testDb);
    const plain = await createTestUser(testDb);
    const { organization, membership } = await createTestOrganization(
      testDb,
      owner.id,
    );
    await addOrganizationMember(testDb, {
      organizationId: organization.id,
      userId: plain.id,
      addedBy: owner.id,
    });
    await createTestWorkspace(testDb, organization.id, owner.id);

    const { workspaces: list } = await workspacesService.getWorkspaces({
      filters: { userId: plain.id },
    });

    expect(list).toHaveLength(0);
    expect(membership.role).toBe("owner");
  });

  it("lists only the joined workspace for a non-owner workspace member", async () => {
    const owner = await createTestUser(testDb);
    const member = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);
    const plainMembership = await addOrganizationMember(testDb, {
      organizationId: organization.id,
      userId: member.id,
      addedBy: owner.id,
    });
    const joined = await createTestWorkspace(testDb, organization.id, owner.id);
    const hidden = await createTestWorkspace(testDb, organization.id, owner.id);
    await addWorkspaceMember(testDb, {
      workspaceId: joined.id,
      organizationMemberId: plainMembership.id,
      organizationId: organization.id,
      role: "member",
      addedBy: owner.id,
    });

    const { workspaces: list } = await workspacesService.getWorkspaces({
      filters: { userId: member.id },
    });

    expect(list.map((item) => item.workspace.id)).toEqual([joined.id]);
    expect(list[0]?.workspace.id).not.toBe(hidden.id);
    expect(list[0]?.member.id).toBe(plainMembership.id);
    expect(list[0]?.member.userId).toBe(member.id);
  });
});

describe("WorkspacesService.updateWorkspace", () => {
  it("renames with a regenerated slug and writes the audit diff", async () => {
    const owner = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);
    const workspace = await createTestWorkspace(
      testDb,
      organization.id,
      owner.id,
      { name: "Downtown" },
    );

    const { workspace: updated } = await workspacesService.updateWorkspace({
      id: workspace.id,
      userId: owner.id,
      name: "Harbor",
    });

    expect(updated?.name).toBe("Harbor");
    expect(updated?.slug).toMatch(/^harbor-/);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.workspaceId, workspace.id));
    const updateLogs = logs.filter((log) => log.action === "updated");
    expect(updateLogs).toHaveLength(1);
    expect(updateLogs[0]?.changes).toEqual({
      name: { from: "Downtown", to: "Harbor" },
      slug: { from: workspace.slug, to: updated?.slug },
    });
  });

  it("defaults the money-time settings on create", async () => {
    const owner = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);

    const workspace = await createTestWorkspace(
      testDb,
      organization.id,
      owner.id,
    );

    expect(workspace.currency).toBe("USD");
    expect(workspace.timezone).toBe("UTC");
    expect(workspace.businessDayBoundary).toBe("00:00");
  });

  it("updates the money-time settings and writes the audit diff", async () => {
    const owner = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);
    const workspace = await createTestWorkspace(
      testDb,
      organization.id,
      owner.id,
    );

    const { workspace: updated } = await workspacesService.updateWorkspace({
      id: workspace.id,
      userId: owner.id,
      currency: "EUR",
      timezone: "America/New_York",
      businessDayBoundary: "04:00",
    });

    expect(updated).toMatchObject({
      currency: "EUR",
      minorUnits: 2,
      timezone: "America/New_York",
      businessDayBoundary: "04:00",
    });

    const [row] = await testDb
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspace.id));
    expect(row?.currency).toBe("EUR");
    expect(row?.timezone).toBe("America/New_York");
    expect(row?.businessDayBoundary).toBe("04:00");

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.workspaceId, workspace.id));
    const updateLogs = logs.filter((log) => log.action === "updated");
    expect(updateLogs).toHaveLength(1);
    expect(updateLogs[0]?.changes).toEqual({
      currency: { from: "USD", to: "EUR" },
      timezone: { from: "UTC", to: "America/New_York" },
      businessDayBoundary: { from: "00:00", to: "04:00" },
    });

    // Zero-decimal currencies resolve through the same response shape.
    const { workspace: rial } = await workspacesService.updateWorkspace({
      id: workspace.id,
      userId: owner.id,
      currency: "IRR",
    });
    expect(rial).toMatchObject({
      currency: "IRR",
      minorUnits: 0,
    });
  });

  it("returns the current row and writes no audit row when no field differs", async () => {
    const owner = await createTestUser(testDb);
    const { organization } = await createTestOrganization(testDb, owner.id);
    const workspace = await createTestWorkspace(
      testDb,
      organization.id,
      owner.id,
    );
    const logsBefore = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.workspaceId, workspace.id));

    const { workspace: updated } = await workspacesService.updateWorkspace({
      id: workspace.id,
      userId: owner.id,
      name: workspace.name,
      currency: "USD",
      timezone: "UTC",
      businessDayBoundary: "00:00",
    });

    expect(updated).toMatchObject({
      id: workspace.id,
      name: workspace.name,
      currency: "USD",
    });

    const logsAfter = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.workspaceId, workspace.id));
    expect(logsAfter).toHaveLength(logsBefore.length);
  });
});
