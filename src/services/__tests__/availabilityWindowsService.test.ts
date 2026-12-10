import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import {
  createTestOrganization,
  createTestUser,
  createTestWorkspace,
} from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { availabilityWindows } from "../../db/schemas/availabilityWindows";
import { domainEvents } from "../../db/schemas/domainEvents";
import { menuItems } from "../../db/schemas/menuItems";
import { AvailabilityWindowsService } from "../availabilityWindowsService";
import {
  createAvailabilityWindowSchema,
} from "../availabilityWindowsService";
import { MenuItemsService } from "../menuItemsService";

const availabilityWindowsService = new AvailabilityWindowsService(testDb);
const menuItemsService = new MenuItemsService(testDb);

/** Creates a workspace with one item and returns everything the tests need. */
async function createWorkspaceWithItem(itemName = "Cola") {
  const owner = await createTestUser(testDb, { name: "Hamid" });
  const { organization } = await createTestOrganization(testDb, owner.id);
  const workspace = await createTestWorkspace(testDb, organization.id, owner.id);
  const { item } = await menuItemsService.createMenuItem({
    workspaceId: workspace.id,
    userId: owner.id,
    name: itemName,
    basePrice: 250,
  });

  if (!item) {
    throw new Error(`menu item "${itemName}" was not created`);
  }

  return { owner, organization, workspace, item };
}

async function createWindow(
  props: {
    itemId: string;
    workspaceId: string;
    userId: string;
    daysOfWeek?: Array<number>;
    startTime?: string;
    endTime?: string;
  },
) {
  const { window } = await availabilityWindowsService.createAvailabilityWindow({
    itemId: props.itemId,
    workspaceId: props.workspaceId,
    userId: props.userId,
    daysOfWeek: props.daysOfWeek ?? [1, 2, 3, 4, 5],
    startTime: props.startTime ?? "11:00",
    endTime: props.endTime ?? "14:00",
  });

  if (!window) {
    throw new Error("availability window was not created");
  }

  return window;
}

describe("AvailabilityWindowsService.createAvailabilityWindow", () => {
  it("creates the window, persists it normalized, and writes the audit and event rows", async () => {
    const { owner, organization, workspace, item } =
      await createWorkspaceWithItem();

    const window = await createWindow({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(window).toMatchObject({
      menuItemId: item.id,
      daysOfWeek: [1, 2, 3, 4, 5],
      startTime: "11:00:00",
      endTime: "14:00:00",
    });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, window.id));
    expect(log).toMatchObject({
      action: "created",
      entityType: "availability_window",
      organizationId: organization.id,
      workspaceId: workspace.id,
      actorUserId: owner.id,
      actorLabel: "Hamid",
    });
    expect(log?.summary).toContain("Cola");

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    const windowEvents = events.filter(
      (event) => event.type === "catalog.availability_window.created",
    );
    expect(windowEvents).toHaveLength(1);
    expect(windowEvents[0]).toMatchObject({
      payload: { itemId: item.id, windowId: window.id },
    });
  });

  it("accepts overnight windows and seasonal effective dates", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();

    const { window } = await availabilityWindowsService.createAvailabilityWindow({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      daysOfWeek: [5],
      startTime: "22:00",
      endTime: "02:00",
      effectiveFrom: "2026-12-01",
      effectiveUntil: "2027-01-31",
    });

    expect(window).toMatchObject({
      startTime: "22:00:00",
      endTime: "02:00:00",
      effectiveFrom: "2026-12-01",
      effectiveUntil: "2027-01-31",
    });
  });

  it("returns null for an item of another workspace", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const other = await createWorkspaceWithItem("Foreign Item");

    const result = await availabilityWindowsService.createAvailabilityWindow({
      itemId: item.id,
      workspaceId: other.workspace.id,
      userId: owner.id,
      daysOfWeek: [0],
      startTime: "11:00",
      endTime: "14:00",
    });

    expect(result.window).toBeNull();
    expect(other.item.id).not.toBe(item.id);
  });

  it("rejects a zero-length window at the schema level", () => {
    const result = createAvailabilityWindowSchema.safeParse({
      daysOfWeek: [1],
      startTime: "11:00",
      endTime: "11:00",
    });

    expect(result.success).toBe(false);
  });

  it("rejects malformed times, dates, and empty day lists at the schema level", () => {
    expect(
      createAvailabilityWindowSchema.safeParse({
        daysOfWeek: [1],
        startTime: "24:00",
        endTime: "14:00",
      }).success,
    ).toBe(false);
    expect(
      createAvailabilityWindowSchema.safeParse({
        daysOfWeek: [1],
        startTime: "11:00",
        endTime: "14:00",
        effectiveFrom: "12/01/2026",
      }).success,
    ).toBe(false);
    expect(
      createAvailabilityWindowSchema.safeParse({
        daysOfWeek: [],
        startTime: "11:00",
        endTime: "14:00",
      }).success,
    ).toBe(false);
    expect(
      createAvailabilityWindowSchema.safeParse({
        daysOfWeek: [7],
        startTime: "11:00",
        endTime: "14:00",
      }).success,
    ).toBe(false);
  });
});

describe("AvailabilityWindowsService.getAvailabilityWindows", () => {
  it("lists the item's windows only and returns null for a foreign item", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    await createWindow({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    const other = await createWorkspaceWithItem("Foreign Item");
    await createWindow({
      itemId: other.item.id,
      workspaceId: other.workspace.id,
      userId: other.owner.id,
    });

    const result = await availabilityWindowsService.getAvailabilityWindows({
      itemId: item.id,
      workspaceId: workspace.id,
    });
    const foreign = await availabilityWindowsService.getAvailabilityWindows({
      itemId: item.id,
      workspaceId: other.workspace.id,
    });

    expect(result?.windows).toHaveLength(1);
    expect(foreign).toBeNull();
  });
});

describe("AvailabilityWindowsService.deleteAvailabilityWindow", () => {
  it("hard-deletes the window and 404s a window of another item", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const window = await createWindow({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    const other = await createWorkspaceWithItem("Foreign Item");
    const otherWindow = await createWindow({
      itemId: other.item.id,
      workspaceId: other.workspace.id,
      userId: other.owner.id,
    });

    const deleted = await availabilityWindowsService.deleteAvailabilityWindow({
      itemId: item.id,
      windowId: window.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(deleted.window?.id).toBe(window.id);

    const [row] = await testDb
      .select()
      .from(availabilityWindows)
      .where(eq(availabilityWindows.id, window.id));
    expect(row).toBeUndefined();

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, window.id),
          eq(activityLogs.action, "deleted"),
        ),
      );
    expect(log?.action).toBe("deleted");

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "catalog.item.created",
      "catalog.availability_window.created",
      "catalog.availability_window.deleted",
    ]);

    const foreignDelete =
      await availabilityWindowsService.deleteAvailabilityWindow({
        itemId: item.id,
        windowId: otherWindow.id,
        workspaceId: workspace.id,
        userId: owner.id,
      });
    expect(foreignDelete.window).toBeNull();
  });

  it("deleting the item removes its windows (cascade)", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    await createWindow({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    // The service layer never hard-deletes items; go through the table to
    // exercise the FK cascade directly.
    await testDb.delete(menuItems).where(eq(menuItems.id, item.id));

    const rows = await testDb
      .select()
      .from(availabilityWindows)
      .where(eq(availabilityWindows.menuItemId, item.id));
    expect(rows).toHaveLength(0);
  });
});
