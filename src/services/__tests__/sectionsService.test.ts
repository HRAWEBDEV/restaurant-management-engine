import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { sections } from "../../db/schemas/sections";
import { ConflictError } from "../../utils/ConflictError";
import { SectionsService } from "../sectionsService";

const sectionsService = new SectionsService(testDb);

/** Creates a section through the service and returns the row. */
async function createSection(
  workspaceId: string,
  userId: string,
  name: string,
) {
  const { section } = await sectionsService.createSection({
    workspaceId,
    userId,
    name,
  });

  if (!section) {
    throw new Error(`section "${name}" was not created`);
  }

  return section;
}

describe("SectionsService.createSection", () => {
  it("creates the section appended to the end and writes the audit and event rows", async () => {
    const tenant = await createTenant(testDb);

    const first = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const second = await createSection(tenant.workspace.id, tenant.user.id, "Patio");

    expect(first.position).toBe(0);
    expect(second.position).toBe(1);

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, second.id));
    expect(log).toMatchObject({
      action: "created",
      entityType: "floor_section",
      organizationId: tenant.organization.id,
      workspaceId: tenant.workspace.id,
      actorUserId: tenant.user.id,
    });

    const [event] = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(event).toMatchObject({
      type: "floor.section.created",
      payload: { sectionId: first.id },
    });
  });

  it("raises ConflictError when the name is already used in the workspace", async () => {
    const tenant = await createTenant(testDb);
    await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");

    await expect(
      sectionsService.createSection({
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        name: "Main Hall",
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns null when the workspace does not exist", async () => {
    const { section } = await sectionsService.createSection({
      workspaceId: "00000000-0000-4000-8000-00000000000f",
      userId: "user_doesnotmatter",
      name: "Nowhere",
    });

    expect(section).toBeNull();
  });
});

describe("SectionsService.getSections", () => {
  it("lists the workspace's sections in position order only", async () => {
    const tenant = await createTenant(testDb);
    const mainHall = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const patio = await createSection(tenant.workspace.id, tenant.user.id, "Patio");
    const other = await createTenant(testDb);
    await createSection(other.workspace.id, other.user.id, "Foreign");

    const { sections: rows } = await sectionsService.getSections({
      filters: { workspaceId: tenant.workspace.id },
    });

    expect(rows.map((section) => section.id)).toEqual([mainHall.id, patio.id]);
  });
});

describe("SectionsService.updateSection", () => {
  it("renames, repositions, and writes the audit diff", async () => {
    const tenant = await createTenant(testDb);
    const section = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");

    const { section: updated } = await sectionsService.updateSection({
      id: section.id,
      workspaceId: tenant.workspace.id,
      name: "Dining Room",
      position: 3,
      userId: tenant.user.id,
    });

    expect(updated).toMatchObject({ name: "Dining Room", position: 3 });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, section.id),
          eq(activityLogs.action, "updated"),
        ),
      );
    expect(log?.changes).toMatchObject({
      name: { from: "Main Hall", to: "Dining Room" },
      position: { from: 0, to: 3 },
    });
  });

  it("returns the current row without an audit row on a no-change request", async () => {
    const tenant = await createTenant(testDb);
    const section = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");

    const { section: unchanged } = await sectionsService.updateSection({
      id: section.id,
      workspaceId: tenant.workspace.id,
      name: "Main Hall",
      userId: tenant.user.id,
    });

    expect(unchanged?.id).toBe(section.id);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, section.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]?.action).toBe("created");
  });

  it("raises ConflictError when renaming to a used name", async () => {
    const tenant = await createTenant(testDb);
    await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const patio = await createSection(tenant.workspace.id, tenant.user.id, "Patio");

    await expect(
      sectionsService.updateSection({
        id: patio.id,
        workspaceId: tenant.workspace.id,
        name: "Main Hall",
        userId: tenant.user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns null for another workspace's section", async () => {
    const tenant = await createTenant(testDb);
    const section = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const other = await createTenant(testDb);

    const { section: missing } = await sectionsService.updateSection({
      id: section.id,
      workspaceId: other.workspace.id,
      name: "Renamed",
      userId: other.user.id,
    });

    expect(missing).toBeNull();
  });
});

describe("SectionsService.deleteSection", () => {
  it("archives instead of deleting and writes the archived audit row and event", async () => {
    const tenant = await createTenant(testDb);
    const section = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");

    const { section: archived } = await sectionsService.deleteSection({
      id: section.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
    });

    expect(archived).toMatchObject({ id: section.id, isActive: false });

    const [row] = await testDb
      .select()
      .from(sections)
      .where(eq(sections.id, section.id));
    expect(row?.isActive).toBe(false);

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, section.id),
          eq(activityLogs.action, "archived"),
        ),
      );
    expect(log).toMatchObject({ entityType: "floor_section" });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "floor.section.created",
      "floor.section.archived",
    ]);
  });

  it("is idempotent on an already archived section", async () => {
    const tenant = await createTenant(testDb);
    const section = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    await sectionsService.deleteSection({
      id: section.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
    });

    const { section: again } = await sectionsService.deleteSection({
      id: section.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
    });

    expect(again?.isActive).toBe(false);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, section.id),
          eq(activityLogs.action, "archived"),
        ),
      );
    expect(logs).toHaveLength(1);
  });

  it("returns null for another workspace's section", async () => {
    const tenant = await createTenant(testDb);
    const section = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const other = await createTenant(testDb);

    const { section: missing } = await sectionsService.deleteSection({
      id: section.id,
      workspaceId: other.workspace.id,
      userId: other.user.id,
    });

    expect(missing).toBeNull();
  });
});

describe("SectionsService.reorderSections", () => {
  it("rewrites positions from the full ordered list and audits only moves", async () => {
    const tenant = await createTenant(testDb);
    const mainHall = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const patio = await createSection(tenant.workspace.id, tenant.user.id, "Patio");
    const bar = await createSection(tenant.workspace.id, tenant.user.id, "Bar");

    const { sections: reordered } = await sectionsService.reorderSections({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      sectionIds: [bar.id, patio.id, mainHall.id],
    });

    expect(reordered.map((section) => section.name)).toEqual([
      "Bar",
      "Patio",
      "Main Hall",
    ]);
    expect(reordered.map((section) => section.position)).toEqual([0, 1, 2]);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.workspaceId, tenant.workspace.id));
    const reorderLogs = logs.filter((log) =>
      log.summary.includes("reordered section"),
    );
    expect(reorderLogs).toHaveLength(2);
    expect(reorderLogs.map((log) => log.entityId).sort()).toEqual(
      [bar.id, mainHall.id].sort(),
    );
  });

  it("raises ConflictError when the list does not match the workspace's sections", async () => {
    const tenant = await createTenant(testDb);
    const mainHall = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const patio = await createSection(tenant.workspace.id, tenant.user.id, "Patio");

    await expect(
      sectionsService.reorderSections({
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        sectionIds: [mainHall.id],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const other = await createTenant(testDb);
    const foreign = await createSection(other.workspace.id, other.user.id, "Foreign");

    await expect(
      sectionsService.reorderSections({
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        sectionIds: [mainHall.id, patio.id, foreign.id],
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("rolls back the reorder and its audit rows when the transaction fails", async () => {
    const tenant = await createTenant(testDb);
    const mainHall = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const patio = await createSection(tenant.workspace.id, tenant.user.id, "Patio");

    await expect(
      testDb.transaction(async (tx) => {
        await new SectionsService(tx).reorderSections({
          workspaceId: tenant.workspace.id,
          userId: tenant.user.id,
          sectionIds: [patio.id, mainHall.id],
        });

        throw new Error("rollback");
      }),
    ).rejects.toMatchObject({ message: "rollback" });

    const rows = await testDb
      .select()
      .from(sections)
      .where(eq(sections.workspaceId, tenant.workspace.id));
    expect(rows.find((row) => row.id === mainHall.id)?.position).toBe(0);
    expect(rows.find((row) => row.id === patio.id)?.position).toBe(1);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.workspaceId, tenant.workspace.id),
          eq(activityLogs.entityType, "floor_section"),
        ),
      );
    expect(logs.filter((log) => log.summary.includes("reordered"))).toHaveLength(
      0,
    );
  });

  it("writes one updated event per moved section", async () => {
    const tenant = await createTenant(testDb);
    const mainHall = await createSection(tenant.workspace.id, tenant.user.id, "Main Hall");
    const patio = await createSection(tenant.workspace.id, tenant.user.id, "Patio");

    await sectionsService.reorderSections({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      sectionIds: [patio.id, mainHall.id],
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);

    // The reorder swaps both sections (0 <-> 1), so each writes its own
    // updated event, mirroring its audit row.
    expect(events.map((event) => event.type)).toEqual([
      "floor.section.created",
      "floor.section.created",
      "floor.section.updated",
      "floor.section.updated",
    ]);
    expect(events[2]?.payload).toEqual({ sectionId: mainHall.id });
    expect(events[3]?.payload).toEqual({ sectionId: patio.id });
  });
});
