import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { tableStateHistory } from "../../db/schemas/tableStateHistory";
import { tables } from "../../db/schemas/tables";
import { ConflictError } from "../../utils/ConflictError";
import { TablesService, type TableState } from "../tablesService";
import { SectionsService } from "../sectionsService";

const tablesService = new TablesService(testDb);
const sectionsService = new SectionsService(testDb);

/** Creates a table through the service and returns the row. */
async function createTable(
  workspaceId: string,
  userId: string,
  name: string,
  props: { seatCount?: number; sectionId?: string } = {},
) {
  const { table } = await tablesService.createTable({
    workspaceId,
    userId,
    name,
    seatCount: props.seatCount ?? 4,
    sectionId: props.sectionId ?? null,
    posX: null,
    posY: null,
  });

  if (!table) {
    throw new Error(`table "${name}" was not created`);
  }

  return table;
}

async function createSection(workspaceId: string, userId: string, name: string) {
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

describe("TablesService.createTable", () => {
  it("creates a free table with the creation history row, audit row, and event", async () => {
    const tenant = await createTenant(testDb);

    const { table } = await tablesService.createTable({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      name: "T1",
      seatCount: 4,
      sectionId: null,
      posX: 10,
      posY: 20,
    });

    if (!table) {
      throw new Error("table was not created");
    }

    expect(table).toMatchObject({
      name: "T1",
      seatCount: 4,
      state: "free",
      posX: 10,
      posY: 20,
      mergedIntoId: null,
      isActive: true,
    });

    const history = await testDb
      .select()
      .from(tableStateHistory)
      .where(eq(tableStateHistory.tableId, table.id));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      fromState: null,
      toState: "free",
      reason: "created",
    });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, table.id));
    expect(log).toMatchObject({
      action: "created",
      entityType: "floor_table",
      organizationId: tenant.organization.id,
    });

    const [event] = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(event).toMatchObject({
      type: "floor.table.created",
      payload: { tableId: table.id },
    });
  });

  it("accepts a section of the same workspace and rejects a foreign one", async () => {
    const tenant = await createTenant(testDb);
    const section = await createSection(tenant.workspace.id, tenant.user.id, "Patio");

    const withSection = await createTable(tenant.workspace.id, tenant.user.id, "T1", {
      sectionId: section.id,
    });
    expect(withSection.sectionId).toBe(section.id);

    const other = await createTenant(testDb);
    const foreign = await tablesService.createTable({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      name: "T2",
      seatCount: 2,
      sectionId: other.workspace.id,
      posX: null,
      posY: null,
    });
    expect(foreign.table).toBeNull();
  });

  it("raises ConflictError on a duplicate name", async () => {
    const tenant = await createTenant(testDb);
    await createTable(tenant.workspace.id, tenant.user.id, "T1");

    await expect(
      tablesService.createTable({
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        name: "T1",
        seatCount: 4,
        sectionId: null,
        posX: null,
        posY: null,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("TablesService state machine", () => {
  it("walks every legal transition, writing a history row each time", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1");

    const edges: Array<{ to: TableState; reason?: string }> = [
      { to: "seated" },
      { to: "ordered" },
      { to: "bill_requested" },
      { to: "dirty" },
      { to: "free", reason: "bussed" },
    ];

    for (const edge of edges) {
      const { table: moved } = await tablesService.transitionTableState({
        id: table.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        to: edge.to,
        reason: edge.reason,
      });

      expect(moved?.state).toBe(edge.to);
    }

    const history = await testDb
      .select()
      .from(tableStateHistory)
      .where(eq(tableStateHistory.tableId, table.id))
      .orderBy(tableStateHistory.createdAt);

    // creation row + five transitions
    expect(history).toHaveLength(6);
    expect(history.map((row) => [row.fromState, row.toState])).toEqual([
      [null, "free"],
      ["free", "seated"],
      ["seated", "ordered"],
      ["ordered", "bill_requested"],
      ["bill_requested", "dirty"],
      ["dirty", "free"],
    ]);

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.slice(-5).map((event) => event.type)).toEqual(
      Array(5).fill("floor.table.state_changed"),
    );
  });

  it("409s every illegal transition", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1");

    for (const illegal of ["ordered", "bill_requested", "dirty"] as const) {
      await expect(
        tablesService.transitionTableState({
          id: table.id,
          workspaceId: tenant.workspace.id,
          userId: tenant.user.id,
          to: illegal,
        }),
      ).rejects.toBeInstanceOf(ConflictError);
    }

    const [row] = await testDb
      .select()
      .from(tables)
      .where(eq(tables.id, table.id));
    expect(row?.state).toBe("free");
  });

  it("requires a reason for the seated -> free walk-out edge", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1");
    await tablesService.seatTable({
      id: table.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      partySize: 2,
    });

    await expect(
      tablesService.transitionTableState({
        id: table.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        to: "free",
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const walkedOut = await tablesService.transitionTableState({
      id: table.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      to: "free",
      reason: "walk-out",
    });

    expect(walkedOut.table?.state).toBe("free");
  });

  it("seats only a free table and records the seated event", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1");

    const seated = await tablesService.seatTable({
      id: table.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      partySize: 3,
    });
    expect(seated.table?.state).toBe("seated");

    const [event] = await testDb
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, tenant.workspace.id),
          eq(domainEvents.type, "floor.table.seated"),
        ),
      );
    expect(event).toMatchObject({ payload: { tableId: table.id } });

    await expect(
      tablesService.seatTable({
        id: table.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        partySize: 2,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("TablesService merge and split", () => {
  it("merges free children under a parent, hides them from the grid, and blocks seating", async () => {
    const tenant = await createTenant(testDb);
    const parent = await createTable(tenant.workspace.id, tenant.user.id, "T1");
    const child = await createTable(tenant.workspace.id, tenant.user.id, "T2");

    const merged = await tablesService.mergeTables({
      id: parent.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      childTableIds: [child.id],
    });
    expect(merged.table?.id).toBe(parent.id);

    const [childRow] = await testDb
      .select()
      .from(tables)
      .where(eq(tables.id, child.id));
    expect(childRow?.mergedIntoId).toBe(parent.id);

    const grid = await tablesService.getFloorGrid({
      filters: { workspaceId: tenant.workspace.id },
    });
    const gridTableIds = [
      ...grid.sections.flatMap((section) => section.tables),
      ...grid.tables,
    ].map((table) => table.id);
    expect(gridTableIds).toEqual([parent.id]);

    await expect(
      tablesService.seatTable({
        id: child.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        partySize: 2,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      tablesService.transitionTableState({
        id: child.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        to: "seated",
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("refuses merging an already-merged child, a busy child, or a chain", async () => {
    const tenant = await createTenant(testDb);
    const parent = await createTable(tenant.workspace.id, tenant.user.id, "T1");
    const child = await createTable(tenant.workspace.id, tenant.user.id, "T2");
    const busy = await createTable(tenant.workspace.id, tenant.user.id, "T3");
    const container = await createTable(tenant.workspace.id, tenant.user.id, "T4");
    const inner = await createTable(tenant.workspace.id, tenant.user.id, "T5");

    await tablesService.mergeTables({
      id: parent.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      childTableIds: [child.id],
    });

    // already merged
    await expect(
      tablesService.mergeTables({
        id: parent.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        childTableIds: [child.id],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // not free
    await tablesService.seatTable({
      id: busy.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      partySize: 2,
    });
    await expect(
      tablesService.mergeTables({
        id: parent.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        childTableIds: [busy.id],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // the parent itself is a merged child elsewhere
    const otherParent = await createTable(tenant.workspace.id, tenant.user.id, "T6");
    await expect(
      tablesService.mergeTables({
        id: otherParent.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        childTableIds: [parent.id],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // a table with its own merged children cannot become a child
    await tablesService.mergeTables({
      id: container.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      childTableIds: [inner.id],
    });
    await expect(
      tablesService.mergeTables({
        id: parent.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        childTableIds: [container.id],
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("splits children back into the grid and writes history rows", async () => {
    const tenant = await createTenant(testDb);
    const parent = await createTable(tenant.workspace.id, tenant.user.id, "T1");
    const child = await createTable(tenant.workspace.id, tenant.user.id, "T2");
    await tablesService.mergeTables({
      id: parent.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      childTableIds: [child.id],
    });

    const split = await tablesService.splitTable({
      id: parent.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
    });
    expect(split.table?.id).toBe(parent.id);

    const [childRow] = await testDb
      .select()
      .from(tables)
      .where(eq(tables.id, child.id));
    expect(childRow?.mergedIntoId).toBeNull();

    const grid = await tablesService.getFloorGrid({
      filters: { workspaceId: tenant.workspace.id },
    });
    const gridTableIds = [
      ...grid.sections.flatMap((section) => section.tables),
      ...grid.tables,
    ].map((table) => table.id);
    expect(gridTableIds).toEqual([parent.id, child.id]);

    const history = await testDb
      .select()
      .from(tableStateHistory)
      .where(eq(tableStateHistory.tableId, child.id))
      .orderBy(tableStateHistory.createdAt);
    expect(history.map((row) => row.reason)).toEqual([
      "created",
      `merged into "${parent.name}"`,
      `split from "${parent.name}"`,
    ]);
  });

  it("409s a split with nothing merged into the table", async () => {
    const tenant = await createTenant(testDb);
    const parent = await createTable(tenant.workspace.id, tenant.user.id, "T1");

    await expect(
      tablesService.splitTable({
        id: parent.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("TablesService.saveLayout", () => {
  it("bulk-saves positions and skips unchanged tables", async () => {
    const tenant = await createTenant(testDb);
    const first = await createTable(tenant.workspace.id, tenant.user.id, "T1");
    const second = await createTable(tenant.workspace.id, tenant.user.id, "T2");

    const saved = await tablesService.saveLayout({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      tables: [
        { tableId: first.id, posX: 5, posY: 6 },
        { tableId: second.id, posX: 7, posY: 8 },
      ],
    });

    expect(saved.tables.map((table) => table.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, tenant.workspace.id),
          eq(domainEvents.type, "floor.table.updated"),
        ),
      );
    expect(events).toHaveLength(2);

    // Re-saving the same coordinates changes nothing: no new audit rows.
    const again = await tablesService.saveLayout({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      tables: [
        { tableId: first.id, posX: 5, posY: 6 },
        { tableId: second.id, posX: 7, posY: 8 },
      ],
    });

    expect(again.tables.map((table) => table.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );

    const eventsAfter = await testDb
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, tenant.workspace.id),
          eq(domainEvents.type, "floor.table.updated"),
        ),
      );
    expect(eventsAfter).toHaveLength(2);
  });

  it("returns no rows when one table is unknown", async () => {
    const tenant = await createTenant(testDb);
    const first = await createTable(tenant.workspace.id, tenant.user.id, "T1");

    const saved = await tablesService.saveLayout({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      tables: [
        { tableId: first.id, posX: 5, posY: 6 },
        { tableId: "00000000-0000-4000-8000-00000000000e", posX: 1, posY: 2 },
      ],
    });

    expect(saved.tables).toEqual([]);
  });
});

describe("TablesService.deleteTable", () => {
  it("archives a free table and blocks busy and merge-parent tables", async () => {
    const tenant = await createTenant(testDb);
    const free = await createTable(tenant.workspace.id, tenant.user.id, "T1");
    const parent = await createTable(tenant.workspace.id, tenant.user.id, "T2");
    const child = await createTable(tenant.workspace.id, tenant.user.id, "T3");
    const busy = await createTable(tenant.workspace.id, tenant.user.id, "T4");

    await tablesService.mergeTables({
      id: parent.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      childTableIds: [child.id],
    });
    await tablesService.seatTable({
      id: busy.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      partySize: 2,
    });

    await expect(
      tablesService.deleteTable({
        id: parent.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      tablesService.deleteTable({
        id: busy.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const { table: archived } = await tablesService.deleteTable({
      id: free.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
    });
    expect(archived).toMatchObject({ id: free.id, isActive: false });

    const [row] = await testDb
      .select()
      .from(tables)
      .where(eq(tables.id, free.id));
    expect(row?.isActive).toBe(false);
  });
});
