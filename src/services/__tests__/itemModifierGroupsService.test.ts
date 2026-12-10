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
import { itemModifierGroups } from "../../db/schemas/itemModifierGroups";
import { menuItems } from "../../db/schemas/menuItems";
import { ConflictError } from "../../utils/ConflictError";
import { ItemModifierGroupsService } from "../itemModifierGroupsService";
import { MenuItemsService } from "../menuItemsService";
import { ModifierGroupsService } from "../modifierGroupsService";

const itemModifierGroupsService = new ItemModifierGroupsService(testDb);
const modifierGroupsService = new ModifierGroupsService(testDb);
const menuItemsService = new MenuItemsService(testDb);

/** Creates a workspace with one item and returns everything the tests need. */
async function createWorkspaceWithItem(itemName = "Burger") {
  const owner = await createTestUser(testDb, { name: "Hamid" });
  const { organization } = await createTestOrganization(testDb, owner.id);
  const workspace = await createTestWorkspace(testDb, organization.id, owner.id);
  const { item } = await menuItemsService.createMenuItem({
    workspaceId: workspace.id,
    userId: owner.id,
    name: itemName,
    basePrice: 900,
  });

  if (!item) {
    throw new Error(`menu item "${itemName}" was not created`);
  }

  return { owner, organization, workspace, item };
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

describe("ItemModifierGroupsService.getItemModifierGroups", () => {
  it("lists the item's attachments with their group rows, position ordered", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const toppings = await createGroup(workspace.id, owner.id, "Toppings");
    const sizes = await createGroup(workspace.id, owner.id, "Sizes");
    await itemModifierGroupsService.attachModifierGroup({
      itemId: item.id,
      modifierGroupId: toppings.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    await itemModifierGroupsService.attachModifierGroup({
      itemId: item.id,
      modifierGroupId: sizes.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    const result = await itemModifierGroupsService.getItemModifierGroups({
      itemId: item.id,
      workspaceId: workspace.id,
    });

    expect(
      result?.attachments.map((attachment) => attachment.group.id),
    ).toEqual([toppings.id, sizes.id]);
    expect(result?.attachments[0]?.attachment.position).toBe(0);
    expect(result?.attachments[1]?.attachment.position).toBe(1);
  });

  it("returns null for an item of another workspace", async () => {
    const { workspace, item } = await createWorkspaceWithItem();
    const other = await createWorkspaceWithItem("Foreign Burger");

    const result = await itemModifierGroupsService.getItemModifierGroups({
      itemId: item.id,
      workspaceId: other.workspace.id,
    });

    expect(result).toBeNull();
    expect(other.item.id).not.toBe(item.id);
  });
});

describe("ItemModifierGroupsService.attachModifierGroup", () => {
  it("attaches the group with the audit row and event", async () => {
    const { owner, organization, workspace, item } =
      await createWorkspaceWithItem();
    const toppings = await createGroup(workspace.id, owner.id, "Toppings");

    const { attachment } = await itemModifierGroupsService.attachModifierGroup({
      itemId: item.id,
      modifierGroupId: toppings.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(attachment).toMatchObject({
      menuItemId: item.id,
      modifierGroupId: toppings.id,
      position: 0,
    });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, toppings.id),
          eq(activityLogs.action, "attached"),
        ),
      );
    expect(log?.organizationId).toBe(organization.id);
    expect(log?.summary).toContain("Toppings");
    expect(log?.summary).toContain("Burger");

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    const attachedEvents = events.filter(
      (event) => event.type === "catalog.modifier_group.attached",
    );
    expect(attachedEvents).toHaveLength(1);
    expect(attachedEvents[0]).toMatchObject({
      payload: { modifierGroupId: toppings.id, itemId: item.id },
    });
  });

  it("raises ConflictError for an already attached pair", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const toppings = await createGroup(workspace.id, owner.id, "Toppings");
    await itemModifierGroupsService.attachModifierGroup({
      itemId: item.id,
      modifierGroupId: toppings.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    await expect(
      itemModifierGroupsService.attachModifierGroup({
        itemId: item.id,
        modifierGroupId: toppings.id,
        workspaceId: workspace.id,
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns null for a group of another workspace", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const other = await createWorkspaceWithItem("Foreign Burger");
    const foreignGroup = await createGroup(
      other.workspace.id,
      other.owner.id,
      "Foreign Group",
    );

    const result = await itemModifierGroupsService.attachModifierGroup({
      itemId: item.id,
      modifierGroupId: foreignGroup.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(result.attachment).toBeNull();
  });
});

describe("ItemModifierGroupsService.detachModifierGroup", () => {
  it("detaches the edge and 404s a missing attachment", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const toppings = await createGroup(workspace.id, owner.id, "Toppings");
    await itemModifierGroupsService.attachModifierGroup({
      itemId: item.id,
      modifierGroupId: toppings.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    const { attachment } =
      await itemModifierGroupsService.detachModifierGroup({
        itemId: item.id,
        modifierGroupId: toppings.id,
        workspaceId: workspace.id,
        userId: owner.id,
      });

    expect(attachment?.modifierGroupId).toBe(toppings.id);

    const [row] = await testDb
      .select()
      .from(itemModifierGroups)
      .where(eq(itemModifierGroups.menuItemId, item.id));
    expect(row).toBeUndefined();

    const missing = await itemModifierGroupsService.detachModifierGroup({
      itemId: item.id,
      modifierGroupId: toppings.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(missing.attachment).toBeNull();
  });

  it("deleting the item removes its attachments (cascade)", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const toppings = await createGroup(workspace.id, owner.id, "Toppings");
    await itemModifierGroupsService.attachModifierGroup({
      itemId: item.id,
      modifierGroupId: toppings.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    // The service layer never hard-deletes items; go through the table to
    // exercise the FK cascade directly.
    await testDb.delete(menuItems).where(eq(menuItems.id, item.id));

    const rows = await testDb
      .select()
      .from(itemModifierGroups)
      .where(eq(itemModifierGroups.menuItemId, item.id));
    expect(rows).toHaveLength(0);
    expect(owner.id).toBeTruthy();
  });
});
