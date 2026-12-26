import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import {
  createTestOrganization,
  createTestUser,
  createTestWorkspace,
} from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { kitchenStations } from "../../db/schemas/kitchenStations";
import { menuItems } from "../../db/schemas/menuItems";
import { NotFoundError } from "../../utils/NotFoundError";
import { CatalogCategoriesService } from "../catalogCategoriesService";
import { KitchenStationsService } from "../kitchenStationsService";
import { MenuItemsService } from "../menuItemsService";
import { TaxClassesService } from "../taxClassesService";

const menuItemsService = new MenuItemsService(testDb);
const catalogCategoriesService = new CatalogCategoriesService(testDb);
const kitchenStationsService = new KitchenStationsService(testDb);
const taxClassesService = new TaxClassesService(testDb);

/** Creates a workspace and returns everything the tests need. */
async function createWorkspace() {
  const owner = await createTestUser(testDb, { name: "Hamid" });
  const { organization } = await createTestOrganization(testDb, owner.id);
  const workspace = await createTestWorkspace(testDb, organization.id, owner.id);

  return { owner, organization, workspace };
}

async function createCategory(workspaceId: string, userId: string, name: string) {
  const { category } = await catalogCategoriesService.createCategory({
    workspaceId,
    userId,
    name,
  });

  if (!category) {
    throw new Error(`category "${name}" was not created`);
  }

  return category;
}

async function createStation(workspaceId: string, userId: string, name: string) {
  const { station } = await kitchenStationsService.createStation({
    workspaceId,
    userId,
    name,
  });

  if (!station) {
    throw new Error(`station "${name}" was not created`);
  }

  return station;
}

async function createTaxClass(workspaceId: string, userId: string, name: string) {
  const { taxClass } = await taxClassesService.createTaxClass({
    workspaceId,
    userId,
    name,
    rate: 825,
  });

  if (!taxClass) {
    throw new Error(`tax class "${name}" was not created`);
  }

  return taxClass;
}

async function createItem(
  props: {
    workspaceId: string;
    userId: string;
    name: string;
    basePrice?: number;
    categoryId?: string | null;
    stationId?: string | null;
    taxClassId?: string | null;
  },
) {
  const { item } = await menuItemsService.createMenuItem({
    workspaceId: props.workspaceId,
    userId: props.userId,
    name: props.name,
    basePrice: props.basePrice ?? 1000,
    categoryId: props.categoryId ?? null,
    stationId: props.stationId ?? null,
    taxClassId: props.taxClassId ?? null,
  });

  if (!item) {
    throw new Error(`menu item "${props.name}" was not created`);
  }

  return item;
}

describe("MenuItemsService.createMenuItem", () => {
  it("creates the item with the availability defaults, appends within the category, and writes the audit and event rows", async () => {
    const { owner, organization, workspace } = await createWorkspace();
    const starters = await createCategory(workspace.id, owner.id, "Starters");
    const drinks = await createCategory(workspace.id, owner.id, "Drinks");

    const first = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
      categoryId: starters.id,
    });
    const second = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Cola",
      categoryId: drinks.id,
    });
    const third = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Garlic Bread",
      categoryId: starters.id,
    });

    expect(first).toMatchObject({
      workspaceId: workspace.id,
      categoryId: starters.id,
      basePrice: 1000,
      isActive: true,
      isSoldOut: false,
      soldOutUntil: null,
    });
    // Position appends within the category bucket, not across the workspace.
    expect(first.position).toBe(0);
    expect(third.position).toBe(1);
    expect(second.position).toBe(0);

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, first.id));
    expect(log).toMatchObject({
      action: "created",
      entityType: "menu_item",
      organizationId: organization.id,
      workspaceId: workspace.id,
      actorUserId: owner.id,
      actorLabel: "Hamid",
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    // Category creation events land first; the item events follow in insert
    // order.
    const itemEvents = events.filter(
      (event) => event.type === "catalog.item.created",
    );
    expect(itemEvents).toHaveLength(3);
    expect(itemEvents[0]).toMatchObject({
      type: "catalog.item.created",
      payload: { itemId: first.id },
      actorUserId: owner.id,
    });
  });

  it("accepts a same-workspace tax class and station", async () => {
    const { owner, workspace } = await createWorkspace();
    const station = await createStation(workspace.id, owner.id, "Grill");
    const taxClass = await createTaxClass(workspace.id, owner.id, "VAT");

    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Steak",
      stationId: station.id,
      taxClassId: taxClass.id,
    });

    expect(item).toMatchObject({
      stationId: station.id,
      taxClassId: taxClass.id,
    });
  });

  it("raises NotFoundError for a category of another workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    const other = await createWorkspace();
    const foreignCategory = await createCategory(
      other.workspace.id,
      other.owner.id,
      "Foreign",
    );

    await expect(
      menuItemsService.createMenuItem({
        workspaceId: workspace.id,
        userId: owner.id,
        name: "Hijacked",
        basePrice: 100,
        categoryId: foreignCategory.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("raises NotFoundError for a station or tax class of another workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    const other = await createWorkspace();
    const foreignStation = await createStation(
      other.workspace.id,
      other.owner.id,
      "Foreign",
    );
    const foreignTaxClass = await createTaxClass(
      other.workspace.id,
      other.owner.id,
      "Foreign VAT",
    );

    await expect(
      menuItemsService.createMenuItem({
        workspaceId: workspace.id,
        userId: owner.id,
        name: "Hijacked",
        basePrice: 100,
        stationId: foreignStation.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    await expect(
      menuItemsService.createMenuItem({
        workspaceId: workspace.id,
        userId: owner.id,
        name: "Hijacked",
        basePrice: 100,
        taxClassId: foreignTaxClass.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("returns null when the workspace does not exist", async () => {
    const owner = await createTestUser(testDb);

    const { item } = await menuItemsService.createMenuItem({
      workspaceId: "00000000-0000-4000-8000-000000000001",
      userId: owner.id,
      name: "Nowhere",
      basePrice: 100,
    });

    expect(item).toBeNull();
  });
});

describe("MenuItemsService.getMenuItems", () => {
  it("lists the workspace's items with filters, pagination, and the total", async () => {
    const { owner, workspace } = await createWorkspace();
    const starters = await createCategory(workspace.id, owner.id, "Starters");
    await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
      categoryId: starters.id,
    });
    await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Garlic bread",
      categoryId: starters.id,
    });
    await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Cola",
    });
    const other = await createWorkspace();
    await createItem({
      workspaceId: other.workspace.id,
      userId: other.owner.id,
      name: "Foreign Cola",
    });

    const all = await menuItemsService.getMenuItems({
      filters: { workspaceId: workspace.id },
    });
    expect(all.total).toBe(3);
    // Position is per-category bucket: Bruschetta and Cola hold position 0
    // (Starters and the null bucket), Garlic bread position 1 — oldest
    // created breaks ties within a position.
    expect(all.items.map((item) => item.name)).toEqual([
      "Bruschetta",
      "Cola",
      "Garlic bread",
    ]);

    const byCategory = await menuItemsService.getMenuItems({
      filters: { workspaceId: workspace.id, categoryId: starters.id },
    });
    expect(byCategory.total).toBe(2);
    expect(byCategory.items.every((item) => item.categoryId === starters.id))
      .toBe(true);

    const bySearch = await menuItemsService.getMenuItems({
      filters: { workspaceId: workspace.id, q: "cola" },
    });
    expect(bySearch.total).toBe(1);
    expect(bySearch.items[0]?.name).toBe("Cola");

    const page = await menuItemsService.getMenuItems({
      filters: { workspaceId: workspace.id, limit: 2, offset: 1 },
    });
    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.name)).toEqual([
      "Cola",
      "Garlic bread",
    ]);
  });

  it("filters by the active flag", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });
    await menuItemsService.archiveMenuItem({
      id: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    const active = await menuItemsService.getMenuItems({
      filters: { workspaceId: workspace.id, active: true },
    });
    const archived = await menuItemsService.getMenuItems({
      filters: { workspaceId: workspace.id, active: false },
    });

    expect(active.total).toBe(0);
    expect(archived.total).toBe(1);
    expect(archived.items[0]?.id).toBe(item.id);
  });
});

describe("MenuItemsService.getMenuItemById", () => {
  it("returns the item scoped to the workspace and null for foreign ids", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });
    const other = await createWorkspace();

    const { item: found } = await menuItemsService.getMenuItemById({
      id: item.id,
      workspaceId: workspace.id,
    });
    const { item: foreign } = await menuItemsService.getMenuItemById({
      id: item.id,
      workspaceId: other.workspace.id,
    });

    expect(found?.id).toBe(item.id);
    expect(foreign).toBeNull();
  });
});

describe("MenuItemsService.updateMenuItem", () => {
  it("updates the price and name with the audit diff", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
      basePrice: 800,
    });

    const { item: updated } = await menuItemsService.updateMenuItem({
      id: item.id,
      workspaceId: workspace.id,
      name: "Bruschetta Classica",
      basePrice: 900,
      userId: owner.id,
    });

    expect(updated).toMatchObject({ name: "Bruschetta Classica", basePrice: 900 });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, item.id),
          eq(activityLogs.action, "updated"),
        ),
      )
      .orderBy(activityLogs.id);
    expect(log).toMatchObject({
      action: "updated",
      entityType: "menu_item",
      changes: {
        name: { from: "Bruschetta", to: "Bruschetta Classica" },
        basePrice: { from: 800, to: 900 },
      },
    });
  });

  it("clears a reference with an explicit null", async () => {
    const { owner, workspace } = await createWorkspace();
    const starters = await createCategory(workspace.id, owner.id, "Starters");
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
      categoryId: starters.id,
    });

    const { item: updated } = await menuItemsService.updateMenuItem({
      id: item.id,
      workspaceId: workspace.id,
      categoryId: null,
      userId: owner.id,
    });

    expect(updated?.categoryId).toBeNull();
  });

  it("returns the current row without an audit row on a no-change request", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });

    const { item: unchanged } = await menuItemsService.updateMenuItem({
      id: item.id,
      workspaceId: workspace.id,
      name: "Bruschetta",
      userId: owner.id,
    });

    expect(unchanged?.id).toBe(item.id);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, item.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]?.action).toBe("created");
  });

  it("raises NotFoundError for a station of another workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });
    const other = await createWorkspace();
    const foreignStation = await createStation(
      other.workspace.id,
      other.owner.id,
      "Foreign",
    );

    await expect(
      menuItemsService.updateMenuItem({
        id: item.id,
        workspaceId: workspace.id,
        stationId: foreignStation.id,
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("returns null for another workspace's item", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });
    const other = await createWorkspace();

    const { item: missing } = await menuItemsService.updateMenuItem({
      id: item.id,
      workspaceId: other.workspace.id,
      name: "Renamed",
      userId: other.owner.id,
    });

    expect(missing).toBeNull();
  });
});

describe("MenuItemsService.updateMenuItemImage", () => {
  it("sets the image, returns the previous path, and writes the audit diff", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });

    const first = await menuItemsService.updateMenuItemImage({
      id: item.id,
      workspaceId: workspace.id,
      image: "workspaces/x/items/first.png",
      userId: owner.id,
    });
    expect(first.item?.image).toBe("workspaces/x/items/first.png");
    expect(first.previousImage).toBeNull();

    const second = await menuItemsService.updateMenuItemImage({
      id: item.id,
      workspaceId: workspace.id,
      image: "workspaces/x/items/second.png",
      userId: owner.id,
    });
    expect(second.item?.image).toBe("workspaces/x/items/second.png");
    expect(second.previousImage).toBe("workspaces/x/items/first.png");

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, item.id),
          eq(activityLogs.action, "updated"),
        ),
      )
      .orderBy(activityLogs.id);
    expect(log).toMatchObject({
      action: "updated",
      changes: {
        image: { from: null, to: "workspaces/x/items/first.png" },
      },
    });
  });

  it("returns a null item for another workspace's item", async () => {
    const { owner, workspace } = await createWorkspace();
    const other = await createWorkspace();

    const result = await menuItemsService.updateMenuItemImage({
      id: "00000000-0000-4000-8000-0000000000aa",
      workspaceId: other.workspace.id,
      image: "workspaces/x/items/missing.png",
      userId: owner.id,
    });

    expect(result.item).toBeNull();
    expect(result.previousImage).toBeNull();
  });
});

describe("MenuItemsService.deleteMenuItemImage", () => {
  it("clears the image, returns the previous path, and writes the audit diff", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });

    await menuItemsService.updateMenuItemImage({
      id: item.id,
      workspaceId: workspace.id,
      image: "workspaces/x/items/photo.png",
      userId: owner.id,
    });

    const result = await menuItemsService.deleteMenuItemImage({
      id: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(result.item?.image).toBeNull();
    expect(result.previousImage).toBe("workspaces/x/items/photo.png");

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, item.id),
          eq(activityLogs.action, "updated"),
        ),
      )
      .orderBy(activityLogs.id);
    // The image set wrote one "updated" row; the deletion writes the second.
    expect(logs).toHaveLength(2);
    expect(logs[1]?.changes).toMatchObject({
      image: { from: "workspaces/x/items/photo.png", to: null },
    });
  });

  it("is idempotent: clearing an image-less item writes no audit row", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });

    const result = await menuItemsService.deleteMenuItemImage({
      id: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(result.item?.image).toBeNull();
    expect(result.previousImage).toBeNull();

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, item.id))
      .orderBy(activityLogs.id);
    // created only — the image deletion was a no-op.
    expect(logs.map((log) => log.action)).toEqual(["created"]);
  });

  it("returns a null item for another workspace's item", async () => {
    const { owner, workspace } = await createWorkspace();
    const other = await createWorkspace();

    const result = await menuItemsService.deleteMenuItemImage({
      id: "00000000-0000-4000-8000-0000000000aa",
      workspaceId: other.workspace.id,
      userId: owner.id,
    });

    expect(result.item).toBeNull();
    expect(result.previousImage).toBeNull();
  });
});

describe("MenuItemsService.archiveMenuItem", () => {
  it("archives instead of deleting and is idempotent", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });

    const { item: archived } = await menuItemsService.archiveMenuItem({
      id: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(archived?.isActive).toBe(false);

    const [row] = await testDb
      .select()
      .from(menuItems)
      .where(eq(menuItems.id, item.id));
    expect(row?.id).toBe(item.id);

    const again = await menuItemsService.archiveMenuItem({
      id: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(again.item?.isActive).toBe(false);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, item.id))
      .orderBy(activityLogs.id);
    // created + one archived (the second call is a no-op).
    expect(logs.map((log) => log.action)).toEqual(["created", "archived"]);
  });

  it("returns null for another workspace's item", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });
    const other = await createWorkspace();

    const { item: missing } = await menuItemsService.archiveMenuItem({
      id: item.id,
      workspaceId: other.workspace.id,
      userId: other.owner.id,
    });

    expect(missing).toBeNull();
  });
});

describe("MenuItemsService sold-out lifecycle", () => {
  it("marks sold out indefinitely, then with an expiry, and writes the audit and event rows", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });

    const { item: firstMark } = await menuItemsService.setSoldOut({
      id: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(firstMark).toMatchObject({ isSoldOut: true, soldOutUntil: null });

    const until = new Date("2026-12-31T12:00:00.000Z");
    const { item: withExpiry } = await menuItemsService.setSoldOut({
      id: item.id,
      workspaceId: workspace.id,
      until,
      userId: owner.id,
    });
    expect(withExpiry?.isSoldOut).toBe(true);
    expect(withExpiry?.soldOutUntil?.getTime()).toBe(until.getTime());

    // Re-marking with the same expiry is a no-op.
    const { item: unchanged } = await menuItemsService.setSoldOut({
      id: item.id,
      workspaceId: workspace.id,
      until,
      userId: owner.id,
    });
    expect(unchanged?.id).toBe(item.id);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, item.id))
      .orderBy(activityLogs.id);
    expect(logs.map((log) => log.action)).toEqual([
      "created",
      "sold_out",
      "sold_out",
    ]);

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "catalog.item.created",
      "catalog.item.sold_out",
      "catalog.item.sold_out",
    ]);
  });

  it("restocks and clears the expiry, idempotently", async () => {
    const { owner, workspace } = await createWorkspace();
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Bruschetta",
    });
    await menuItemsService.setSoldOut({
      id: item.id,
      workspaceId: workspace.id,
      until: new Date("2026-12-31T12:00:00.000Z"),
      userId: owner.id,
    });

    const { item: restocked } = await menuItemsService.restockMenuItem({
      id: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(restocked).toMatchObject({ isSoldOut: false, soldOutUntil: null });

    const { item: unchanged } = await menuItemsService.restockMenuItem({
      id: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(unchanged?.id).toBe(item.id);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, item.id))
      .orderBy(activityLogs.id);
    expect(logs.map((log) => log.action)).toEqual([
      "created",
      "sold_out",
      "restocked",
    ]);

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "catalog.item.created",
      "catalog.item.sold_out",
      "catalog.item.restocked",
    ]);
  });
});

describe("MenuItemsService station routing cleanup", () => {
  it("clears the item's station when the station is deleted", async () => {
    const { owner, workspace } = await createWorkspace();
    const station = await createStation(workspace.id, owner.id, "Grill");
    const item = await createItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Steak",
      stationId: station.id,
    });

    await kitchenStationsService.deleteStation({
      id: station.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    const [row] = await testDb
      .select()
      .from(menuItems)
      .where(and(eq(menuItems.id, item.id), eq(menuItems.workspaceId, workspace.id)));
    expect(row?.stationId).toBeNull();
  });
});
