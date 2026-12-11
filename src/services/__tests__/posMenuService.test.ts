import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import {
  createTestOrganization,
  createTestUser,
  createTestWorkspace,
} from "../../db/__tests__/helpers/factories";
import { AvailabilityWindowsService } from "../availabilityWindowsService";
import { CatalogCategoriesService } from "../catalogCategoriesService";
import { ItemModifierGroupsService } from "../itemModifierGroupsService";
import { ItemVariantsService } from "../itemVariantsService";
import { MenuItemsService } from "../menuItemsService";
import { ModifierGroupsService } from "../modifierGroupsService";
import { PosMenuService } from "../posMenuService";
import { WorkspacesService } from "../workspacesService";

const posMenuService = new PosMenuService(testDb);
const catalogCategoriesService = new CatalogCategoriesService(testDb);
const menuItemsService = new MenuItemsService(testDb);
const itemVariantsService = new ItemVariantsService(testDb);
const modifierGroupsService = new ModifierGroupsService(testDb);
const itemModifierGroupsService = new ItemModifierGroupsService(testDb);
const availabilityWindowsService = new AvailabilityWindowsService(testDb);
const workspacesService = new WorkspacesService(testDb);

/** A Friday noon UTC — inside weekday lunch windows. */
const fridayLunchUtc = new Date("2026-12-11T12:00:00.000Z");

/** Creates a workspace and returns everything the fixtures need. */
async function createWorkspace() {
  const owner = await createTestUser(testDb);
  const { organization } = await createTestOrganization(testDb, owner.id);
  const workspace = await createTestWorkspace(testDb, organization.id, owner.id);

  return { owner, organization, workspace };
}

async function createCategory(
  workspaceId: string,
  userId: string,
  name: string,
) {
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

async function createItem(
  workspaceId: string,
  userId: string,
  props: {
    name: string;
    categoryId?: string | null;
    isSoldOut?: boolean;
    isActive?: boolean;
  },
) {
  const { item } = await menuItemsService.createMenuItem({
    workspaceId,
    userId,
    name: props.name,
    basePrice: 900,
    categoryId: props.categoryId ?? null,
  });

  if (!item) {
    throw new Error(`menu item "${props.name}" was not created`);
  }

  if (props.isSoldOut) {
    await menuItemsService.setSoldOut({
      id: item.id,
      workspaceId,
      userId,
    });
  }

  if (props.isActive === false) {
    await menuItemsService.archiveMenuItem({
      id: item.id,
      workspaceId,
      userId,
    });
  }

  return item;
}

async function createGroup(
  workspaceId: string,
  userId: string,
  name: string,
) {
  const { modifierGroup } = await modifierGroupsService.createModifierGroup({
    workspaceId,
    userId,
    name,
  });

  if (!modifierGroup) {
    throw new Error(`modifier group "${name}" was not created`);
  }

  return modifierGroup;
}

async function createModifier(
  groupId: string,
  workspaceId: string,
  userId: string,
  name: string,
  props: { isActive?: boolean } = {},
) {
  const { modifier } = await modifierGroupsService.createModifier({
    modifierGroupId: groupId,
    workspaceId,
    userId,
    name,
    priceDelta: 100,
  });

  if (!modifier) {
    throw new Error(`modifier "${name}" was not created`);
  }

  if (props.isActive === false) {
    await modifierGroupsService.archiveModifier({
      modifierGroupId: groupId,
      modifierId: modifier.id,
      workspaceId,
      userId,
    });
  }

  return modifier;
}

describe("PosMenuService.getPosMenu", () => {
  it("serves the availability-filtered tree: categories, items, variants, and flat modifier groups", async () => {
    const { owner, workspace } = await createWorkspace();
    const mains = await createCategory(workspace.id, owner.id, "Mains");
    const hidden = await createCategory(workspace.id, owner.id, "Hidden");
    await catalogCategoriesService.archiveCategory({
      id: hidden.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    // Orderable: in a weekday lunch window.
    const pizza = await createItem(workspace.id, owner.id, {
      name: "Pizza",
      categoryId: mains.id,
    });
    await availabilityWindowsService.createAvailabilityWindow({
      itemId: pizza.id,
      workspaceId: workspace.id,
      userId: owner.id,
      daysOfWeek: [1, 2, 3, 4, 5],
      startTime: "11:00",
      endTime: "14:00",
    });

    // Orderable: no windows means always available.
    const cola = await createItem(workspace.id, owner.id, {
      name: "Cola",
      categoryId: mains.id,
    });

    // Not orderable now: 86'd without expiry.
    const burger = await createItem(workspace.id, owner.id, {
      name: "Burger",
      categoryId: mains.id,
      isSoldOut: true,
    });

    // Not orderable now: window covers another time of day.
    const breakfast = await createItem(workspace.id, owner.id, {
      name: "Breakfast",
      categoryId: mains.id,
    });
    await availabilityWindowsService.createAvailabilityWindow({
      itemId: breakfast.id,
      workspaceId: workspace.id,
      userId: owner.id,
      daysOfWeek: [1, 2, 3, 4, 5],
      startTime: "07:00",
      endTime: "09:00",
    });

    // Never on the menu: archived item, archived category, no category.
    await createItem(workspace.id, owner.id, {
      name: "Old",
      categoryId: mains.id,
      isActive: false,
    });
    await createItem(workspace.id, owner.id, {
      name: "Secret",
      categoryId: hidden.id,
    });
    await createItem(workspace.id, owner.id, {
      name: "NoCategory",
    });

    // Pizza's variants.
    await itemVariantsService.createItemVariant({
      itemId: pizza.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
      priceDelta: 0,
    });
    await itemVariantsService.createItemVariant({
      itemId: pizza.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
      priceDelta: 300,
    });

    // Pizza's modifier graph: toppings (with an archived modifier and a
    // nested crust group), plus an archived side group.
    const toppings = await createGroup(workspace.id, owner.id, "Toppings");
    await createModifier(
      toppings.id,
      workspace.id,
      owner.id,
      "Extra Cheese",
    );
    await createModifier(toppings.id, workspace.id, owner.id, "Secret Sauce", {
      isActive: false,
    });
    const crust = await createGroup(workspace.id, owner.id, "Crust");
    await createModifier(crust.id, workspace.id, owner.id, "Thin", {
      isActive: true,
    });
    await modifierGroupsService.attachChildGroup({
      parentGroupId: toppings.id,
      childGroupId: crust.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    const sides = await createGroup(workspace.id, owner.id, "Sides");
    await modifierGroupsService.archiveModifierGroup({
      id: sides.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    await itemModifierGroupsService.attachModifierGroup({
      itemId: pizza.id,
      modifierGroupId: toppings.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    await itemModifierGroupsService.attachModifierGroup({
      itemId: pizza.id,
      modifierGroupId: sides.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    const result = await posMenuService.getPosMenu({
      workspaceId: workspace.id,
      now: fridayLunchUtc,
    });

    expect(result).not.toBeNull();
    const { menu } = result!;

    expect(menu.currency).toBe("USD");
    expect(menu.minorUnits).toBe(2);
    expect(menu.timezone).toBe("UTC");
    expect(menu.generatedAt).toBe(fridayLunchUtc.toISOString());

    expect(menu.categories).toHaveLength(1);
    const category = menu.categories[0]!;
    expect(category.name).toBe("Mains");
    expect(category.items.map((item) => item.name)).toEqual(["Pizza", "Cola"]);

    const pizzaRow = category.items[0]!;
    expect(pizzaRow.variants.map((variant) => variant.name)).toEqual([
      "Regular",
      "Large",
    ]);

    // Flat by parent: toppings at depth 0 with its active modifiers, crust
    // at depth 1 under toppings; the archived side group never appears.
    expect(pizzaRow.modifierGroups.map((group) => group.name)).toEqual([
      "Toppings",
      "Crust",
    ]);
    const toppingsRow = pizzaRow.modifierGroups[0]!;
    expect(toppingsRow.parentGroupId).toBeNull();
    expect(toppingsRow.depth).toBe(0);
    expect(toppingsRow.modifiers.map((modifier) => modifier.name)).toEqual([
      "Extra Cheese",
    ]);

    const crustRow = pizzaRow.modifierGroups[1]!;
    expect(crustRow.parentGroupId).toBe(toppings.id);
    expect(crustRow.depth).toBe(1);
    expect(crustRow.modifiers.map((modifier) => modifier.name)).toEqual([
      "Thin",
    ]);

    const colaRow = category.items[1]!;
    expect(colaRow.variants).toEqual([]);
    expect(colaRow.modifierGroups).toEqual([]);
  });

  it("interprets availability windows in the workspace timezone", async () => {
    const { owner, workspace } = await createWorkspace();
    await workspacesService.updateWorkspace({
      id: workspace.id,
      userId: owner.id,
      timezone: "America/New_York",
    });
    const mains = await createCategory(workspace.id, owner.id, "Mains");
    const lunch = await createItem(workspace.id, owner.id, {
      name: "Lunch Special",
      categoryId: mains.id,
    });
    // 12:00-13:00 New York time.
    await availabilityWindowsService.createAvailabilityWindow({
      itemId: lunch.id,
      workspaceId: workspace.id,
      userId: owner.id,
      daysOfWeek: [1, 2, 3, 4, 5],
      startTime: "12:00",
      endTime: "13:00",
    });

    // 17:00 UTC = 12:00 EST: inside the window.
    const atNoonEst = await posMenuService.getPosMenu({
      workspaceId: workspace.id,
      now: new Date("2026-12-11T17:00:00.000Z"),
    });
    // 13:00 UTC = 08:00 EST: outside the window.
    const atMorningEst = await posMenuService.getPosMenu({
      workspaceId: workspace.id,
      now: new Date("2026-12-11T13:00:00.000Z"),
    });

    expect(atNoonEst?.menu.categories[0]?.items.map((item) => item.name)).toEqual(
      ["Lunch Special"],
    );
    expect(atMorningEst?.menu.categories).toEqual([]);
    expect(atNoonEst?.menu.timezone).toBe("America/New_York");
  });

  it("returns an empty menu for a workspace with no orderable items", async () => {
    const { owner, workspace } = await createWorkspace();
    await createCategory(workspace.id, owner.id, "Mains");

    const result = await posMenuService.getPosMenu({
      workspaceId: workspace.id,
      now: fridayLunchUtc,
    });

    expect(result?.menu.categories).toEqual([]);
    expect(result?.menu.currency).toBe("USD");
    expect(result?.menu.minorUnits).toBe(2);
  });

  it("returns null for an unknown workspace and never leaks another workspace's rows", async () => {
    const { owner, workspace } = await createWorkspace();
    const mains = await createCategory(workspace.id, owner.id, "Mains");
    await createItem(workspace.id, owner.id, {
      name: "Cola",
      categoryId: mains.id,
    });
    const other = await createWorkspace();
    await createCategory(other.workspace.id, other.owner.id, "Other Mains");

    const missing = await posMenuService.getPosMenu({
      workspaceId: "00000000-0000-4000-8000-000000000001",
      now: fridayLunchUtc,
    });
    const otherMenu = await posMenuService.getPosMenu({
      workspaceId: other.workspace.id,
      now: fridayLunchUtc,
    });

    expect(missing).toBeNull();
    expect(otherMenu?.menu.categories).toEqual([]);
    expect(other.owner.id).not.toBe(owner.id);
  });
});
