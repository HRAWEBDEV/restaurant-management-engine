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
import { itemVariants } from "../../db/schemas/itemVariants";
import { menuItems } from "../../db/schemas/menuItems";
import { ConflictError } from "../../utils/ConflictError";
import { ItemVariantsService } from "../itemVariantsService";
import { MenuItemsService } from "../menuItemsService";

const itemVariantsService = new ItemVariantsService(testDb);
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

async function createVariant(
  props: {
    itemId: string;
    workspaceId: string;
    userId: string;
    name: string;
    priceDelta?: number;
    isDefault?: boolean;
  },
) {
  const { variant } = await itemVariantsService.createItemVariant({
    itemId: props.itemId,
    workspaceId: props.workspaceId,
    userId: props.userId,
    name: props.name,
    priceDelta: props.priceDelta ?? 0,
    ...(props.isDefault !== undefined ? { isDefault: props.isDefault } : {}),
  });

  if (!variant) {
    throw new Error(`variant "${props.name}" was not created`);
  }

  return variant;
}

describe("ItemVariantsService.createItemVariant", () => {
  it("creates the first variant as the default, appends position, and writes the audit and event rows", async () => {
    const { owner, organization, workspace, item } =
      await createWorkspaceWithItem();

    const first = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
      priceDelta: 0,
    });
    const second = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
      priceDelta: 200,
    });

    expect(first).toMatchObject({
      menuItemId: item.id,
      isDefault: true,
      position: 0,
    });
    expect(second).toMatchObject({
      name: "Large",
      priceDelta: 200,
      isDefault: false,
      position: 1,
    });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, second.id));
    expect(log).toMatchObject({
      action: "created",
      entityType: "item_variant",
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
    const variantEvents = events.filter(
      (event) => event.type === "catalog.item_variant.created",
    );
    expect(variantEvents).toHaveLength(2);
    expect(variantEvents[0]).toMatchObject({
      payload: { itemId: item.id, variantId: first.id },
      actorUserId: owner.id,
    });
  });

  it("accepts a negative price delta (deltas are signed)", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();

    const variant = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "No Ice",
      priceDelta: -50,
    });

    expect(variant.priceDelta).toBe(-50);
  });

  it("promotes an explicit default and demotes the previous one", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const first = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });

    const promoted = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
      priceDelta: 200,
      isDefault: true,
    });

    expect(promoted.isDefault).toBe(true);

    const [demotedRow] = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.id, first.id));
    expect(demotedRow?.isDefault).toBe(false);
  });

  it("raises ConflictError when the name is already used on the item", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
    });

    await expect(
      itemVariantsService.createItemVariant({
        itemId: item.id,
        workspaceId: workspace.id,
        userId: owner.id,
        name: "Large",
        priceDelta: 100,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("allows the same name on another item", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
    });
    const { item: otherItem } = await menuItemsService.createMenuItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Fanta",
      basePrice: 250,
    });

    const variant = await createVariant({
      itemId: otherItem!.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
    });

    expect(variant.menuItemId).toBe(otherItem!.id);
  });

  it("returns null for an item of another workspace", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const other = await createWorkspaceWithItem("Foreign Item");

    const result = await itemVariantsService.createItemVariant({
      itemId: item.id,
      workspaceId: other.workspace.id,
      userId: owner.id,
      name: "Large",
      priceDelta: 0,
    });

    expect(result.variant).toBeNull();
    expect(other.item.id).not.toBe(item.id);
  });
});

describe("ItemVariantsService.getItemVariants", () => {
  it("lists the item's variants in position order only", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const regular = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });
    const large = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
    });
    const other = await createWorkspaceWithItem("Fanta");
    await createVariant({
      itemId: other.item.id,
      workspaceId: other.workspace.id,
      userId: other.owner.id,
      name: "Foreign",
    });

    const result = await itemVariantsService.getItemVariants({
      itemId: item.id,
      workspaceId: workspace.id,
    });

    expect(result?.variants.map((variant) => variant.id)).toEqual([
      regular.id,
      large.id,
    ]);
  });

  it("returns null for an item of another workspace", async () => {
    const { workspace, item } = await createWorkspaceWithItem();
    const other = await createWorkspaceWithItem("Foreign Item");

    const result = await itemVariantsService.getItemVariants({
      itemId: item.id,
      workspaceId: other.workspace.id,
    });

    expect(result).toBeNull();
    expect(other.workspace.id).not.toBe(workspace.id);
  });
});

describe("ItemVariantsService.updateItemVariant", () => {
  it("updates name and price delta with the audit diff", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const variant = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
      priceDelta: 200,
    });

    const { variant: updated } = await itemVariantsService.updateItemVariant({
      itemId: item.id,
      variantId: variant.id,
      workspaceId: workspace.id,
      name: "Extra Large",
      priceDelta: 400,
      userId: owner.id,
    });

    expect(updated).toMatchObject({ name: "Extra Large", priceDelta: 400 });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, variant.id),
          eq(activityLogs.action, "updated"),
        ),
      );
    expect(log).toMatchObject({
      entityType: "item_variant",
      changes: {
        name: { from: "Large", to: "Extra Large" },
        priceDelta: { from: 200, to: 400 },
      },
    });
  });

  it("promotes via isDefault and demotes the previous default", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const first = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });
    const second = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
      priceDelta: 200,
    });

    const { variant: updated } = await itemVariantsService.updateItemVariant({
      itemId: item.id,
      variantId: second.id,
      workspaceId: workspace.id,
      isDefault: true,
      userId: owner.id,
    });

    expect(updated?.isDefault).toBe(true);

    const [demotedRow] = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.id, first.id));
    expect(demotedRow?.isDefault).toBe(false);
  });

  it("raises ConflictError when unsetting the default on the current default", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const variant = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });

    await expect(
      itemVariantsService.updateItemVariant({
        itemId: item.id,
        variantId: variant.id,
        workspaceId: workspace.id,
        isDefault: false,
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("raises ConflictError when renaming to a used name", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });
    const large = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
    });

    await expect(
      itemVariantsService.updateItemVariant({
        itemId: item.id,
        variantId: large.id,
        workspaceId: workspace.id,
        name: "Regular",
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns the current row without an audit row on a no-change request", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const variant = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });

    const { variant: unchanged } = await itemVariantsService.updateItemVariant({
      itemId: item.id,
      variantId: variant.id,
      workspaceId: workspace.id,
      name: "Regular",
      priceDelta: 0,
      userId: owner.id,
    });

    expect(unchanged?.id).toBe(variant.id);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, variant.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]?.action).toBe("created");
  });

  it("returns null for a variant of another item", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const variant = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });
    const { item: otherItem } = await menuItemsService.createMenuItem({
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Fanta",
      basePrice: 250,
    });

    const result = await itemVariantsService.updateItemVariant({
      itemId: otherItem!.id,
      variantId: variant.id,
      workspaceId: workspace.id,
      name: "Hijacked",
      userId: owner.id,
    });

    expect(result.variant).toBeNull();
  });
});

describe("ItemVariantsService.deleteItemVariant", () => {
  it("hard-deletes and promotes the oldest remaining variant when the default goes", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const regular = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });
    await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
      priceDelta: 200,
    });

    const { variant: deleted } = await itemVariantsService.deleteItemVariant({
      itemId: item.id,
      variantId: regular.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(deleted?.id).toBe(regular.id);

    const [row] = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.id, regular.id));
    expect(row).toBeUndefined();

    const remaining = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.menuItemId, item.id));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.isDefault).toBe(true);
    expect(remaining[0]?.name).toBe("Large");

    // The promotion writes its own updated audit row on the promoted variant.
    const [promotionLog] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, remaining[0]!.id),
          eq(activityLogs.action, "updated"),
        ),
      );
    expect(promotionLog).toMatchObject({
      entityType: "item_variant",
      changes: { isDefault: { from: false, to: true } },
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "catalog.item.created",
      "catalog.item_variant.created",
      "catalog.item_variant.created",
      "catalog.item_variant.deleted",
      "catalog.item_variant.updated",
    ]);
  });

  it("hard-deletes without promoting when the deleted variant was not the default", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });
    const large = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Large",
      priceDelta: 200,
    });

    const { variant: deleted } = await itemVariantsService.deleteItemVariant({
      itemId: item.id,
      variantId: large.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(deleted?.id).toBe(large.id);

    const remaining = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.menuItemId, item.id));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.isDefault).toBe(true);
  });

  it("deleting the only variant leaves the item without one", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const variant = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });

    await itemVariantsService.deleteItemVariant({
      itemId: item.id,
      variantId: variant.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    const remaining = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.menuItemId, item.id));
    expect(remaining).toHaveLength(0);
  });

  it("returns null for a variant of another item", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    const variant = await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });
    const other = await createWorkspaceWithItem("Foreign Item");

    const result = await itemVariantsService.deleteItemVariant({
      itemId: item.id,
      variantId: variant.id,
      workspaceId: other.workspace.id,
      userId: owner.id,
    });

    expect(result.variant).toBeNull();

    const [stillThere] = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.id, variant.id));
    expect(stillThere?.id).toBe(variant.id);
  });
});

describe("item_variants tenant integrity", () => {
  it("deleting the item removes its variants (cascade)", async () => {
    const { owner, workspace, item } = await createWorkspaceWithItem();
    await createVariant({
      itemId: item.id,
      workspaceId: workspace.id,
      userId: owner.id,
      name: "Regular",
    });

    // The service layer never hard-deletes items; go through the table to
    // exercise the FK cascade directly.
    await testDb.delete(menuItems).where(eq(menuItems.id, item.id));

    const remaining = await testDb
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.menuItemId, item.id));
    expect(remaining).toHaveLength(0);
    expect(owner.id).toBeTruthy();
  });
});
