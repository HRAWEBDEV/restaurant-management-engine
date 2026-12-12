import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { checks as checksTable } from "../../db/schemas/checks";
import { checkLineItems } from "../../db/schemas/checkLineItems";
import { orderLineItems } from "../../db/schemas/orderLineItems";
import { menuItems } from "../../db/schemas/menuItems";
import { ConflictError } from "../../utils/ConflictError";
import { OrdersService } from "../ordersService";
import { OrderLineItemsService } from "../orderLineItemsService";
import { CoursesService } from "../coursesService";
import { ChecksService } from "../checksService";
import { OrderDiscountsService } from "../orderDiscountsService";
import { TaxClassesService } from "../taxClassesService";
import { MenuItemsService } from "../menuItemsService";
import { ItemVariantsService } from "../itemVariantsService";
import { ModifierGroupsService } from "../modifierGroupsService";
import { ItemModifierGroupsService } from "../itemModifierGroupsService";
import { TablesService } from "../tablesService";

const ordersService = new OrdersService(testDb);
const lineItemsService = new OrderLineItemsService(testDb);
const coursesService = new CoursesService(testDb);
const checksService = new ChecksService(testDb);
const discountsService = new OrderDiscountsService(testDb);
const taxClassesService = new TaxClassesService(testDb);
const menuItemsService = new MenuItemsService(testDb);
const variantsService = new ItemVariantsService(testDb);
const modifierGroupsService = new ModifierGroupsService(testDb);
const itemModifierGroupsService = new ItemModifierGroupsService(testDb);
const tablesService = new TablesService(testDb);

type Catalog = {
  taxClassId: string;
  burgerId: string;
  friesId: string;
  variantId: string;
  groupId: string;
  cheeseId: string;
  noOnionsId: string;
};

/** Seeds a small catalog: two items, a variant, an attached modifier group. */
async function seedCatalog(
  workspaceId: string,
  userId: string,
): Promise<Catalog> {
  const { taxClass } = await taxClassesService.createTaxClass({
    workspaceId,
    userId,
    name: "Sales tax",
    rate: 825,
  });
  if (!taxClass) throw new Error("tax class was not created");

  const { item: burger } = await menuItemsService.createMenuItem({
    workspaceId,
    userId,
    name: "Classic Burger",
    basePrice: 1200,
    taxClassId: taxClass.id,
  });
  if (!burger) throw new Error("burger was not created");

  const { item: fries } = await menuItemsService.createMenuItem({
    workspaceId,
    userId,
    name: "Fries",
    basePrice: 400,
    taxClassId: taxClass.id,
  });
  if (!fries) throw new Error("fries were not created");

  const { variant } = await variantsService.createItemVariant({
    workspaceId,
    userId,
    itemId: burger.id,
    name: "Large",
    priceDelta: 200,
  });
  if (!variant) throw new Error("variant was not created");

  const { modifierGroup } = await modifierGroupsService.createModifierGroup({
    workspaceId,
    userId,
    name: "Toppings",
  });
  if (!modifierGroup) throw new Error("modifier group was not created");

  const { modifier: cheese } = await modifierGroupsService.createModifier({
    workspaceId,
    userId,
    modifierGroupId: modifierGroup.id,
    name: "Extra Cheese",
    priceDelta: 100,
  });
  if (!cheese) throw new Error("cheese modifier was not created");

  const { modifier: noOnions } = await modifierGroupsService.createModifier({
    workspaceId,
    userId,
    modifierGroupId: modifierGroup.id,
    name: "No Onions",
    priceDelta: 0,
  });
  if (!noOnions) throw new Error("no onions modifier was not created");

  const { attachment } = await itemModifierGroupsService.attachModifierGroup({
    workspaceId,
    userId,
    itemId: burger.id,
    modifierGroupId: modifierGroup.id,
  });
  if (!attachment) throw new Error("attachment was not created");

  return {
    taxClassId: taxClass.id,
    burgerId: burger.id,
    friesId: fries.id,
    variantId: variant.id,
    groupId: modifierGroup.id,
    cheeseId: cheese.id,
    noOnionsId: noOnions.id,
  };
}

type OrderFixture = {
  orderId: string;
  version: number;
};

async function createOpenOrder(
  workspaceId: string,
  userId: string,
): Promise<OrderFixture> {
  const { order } = await ordersService.createOrder({
    workspaceId,
    userId,
    type: "takeaway",
    tableId: null,
    customerName: null,
    customerPhone: null,
    notes: null,
  });
  if (!order) throw new Error("order was not created");

  const { order: placed } = await ordersService.placeOrder({
    id: order.id,
    workspaceId,
    userId,
    version: order.version,
  });
  if (!placed) throw new Error("order was not placed");

  return { orderId: order.id, version: placed.version };
}

async function addItem(
  workspaceId: string,
  userId: string,
  fixture: OrderFixture,
  item: {
    menuItemId: string;
    variantId?: string | null;
    modifierIds?: string[];
    quantity?: number;
    seatNumber?: number | null;
    note?: string | null;
    courseId?: string | null;
  },
) {
  const result = await lineItemsService.addLineItems({
    orderId: fixture.orderId,
    workspaceId,
    userId,
    version: fixture.version,
    items: [
      {
        menuItemId: item.menuItemId,
        variantId: item.variantId ?? null,
        modifierIds: item.modifierIds ?? [],
        quantity: item.quantity ?? 1,
        seatNumber: item.seatNumber ?? null,
        note: item.note ?? null,
        courseId: item.courseId ?? null,
      },
    ],
  });

  if (!result.order) throw new Error("line item was not added");
  fixture.version = result.order.version;

  const line = result.lineItems[0];
  if (!line) throw new Error("line item row missing");

  return line;
}

describe("OrderLineItemsService.addLineItems", () => {
  it("resolves prices server-side and snapshots names, price, and tax rate", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(
      tenant.workspace.id,
      tenant.user.id,
    );
    const fixture = await createOpenOrder(
      tenant.workspace.id,
      tenant.user.id,
    );

    const line = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
      variantId: catalog.variantId,
      modifierIds: [catalog.cheeseId],
      quantity: 2,
    });

    // base 1200 + variant 200 + modifier 100 = 1500 per unit.
    expect(line).toMatchObject({
      itemName: "Classic Burger",
      variantName: "Large",
      unitPrice: 1500,
      taxRate: 825,
      quantity: 2,
      status: "placed",
    });

    const aggregate = await ordersService.getOrderById({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
    });
    // subtotal 3000; tax 3000*825/10000 = 247.5 -> 248 (banker's: 2475 -> 248).
    expect(aggregate.order).toMatchObject({
      subtotal: 3000,
      taxTotal: 248,
      total: 3248,
      version: fixture.version,
    });

    const modifiers = aggregate.lineItems[0]?.modifiers ?? [];
    expect(modifiers).toHaveLength(1);
    expect(modifiers[0]).toMatchObject({
      name: "Extra Cheese",
      priceDelta: 100,
    });

    // The line landed on the order's default check.
    const check = aggregate.checks[0];
    expect(check?.lineItemIds).toContain(line.id);
    expect(check).toMatchObject({ subtotal: 3000, total: 3248 });
  });

  it("uses the item's default variant when none is named", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    const line = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
    });

    expect(line.variantName).toBe("Large");
    // base 1200 + default variant 200.
    expect(line.unitPrice).toBe(1400);
  });

  it("refuses foreign variants and unattached modifiers", async () => {
    const tenant = await createTenant(testDb);
    const otherTenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    await expect(
      lineItemsService.addLineItems({
        orderId: fixture.orderId,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        items: [
          {
            menuItemId: catalog.burgerId,
            variantId: otherTenant.workspace.id, // not a variant id at all
            modifierIds: [],
            quantity: 1,
            seatNumber: null,
            note: null,
            courseId: null,
          },
        ],
      }),
    ).rejects.toThrow(/variant|menu item/);

    // A modifier from another group: create a second group and try its
    // modifier on the burger.
    const { modifierGroup: otherGroup } =
      await modifierGroupsService.createModifierGroup({
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        name: "Other group",
      });
    if (!otherGroup) throw new Error("other group missing");

    const { modifier: rogue } = await modifierGroupsService.createModifier({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      modifierGroupId: otherGroup.id,
      name: "Rogue",
      priceDelta: 50,
    });
    if (!rogue) throw new Error("rogue modifier missing");

    await expect(
      lineItemsService.addLineItems({
        orderId: fixture.orderId,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        items: [
          {
            menuItemId: catalog.burgerId,
            modifierIds: [rogue.id],
            quantity: 1,
          },
        ],
      }),
    ).rejects.toThrow(/not attached/);
  });

  it("refuses an 86'd item and keeps snapshots after catalog edits", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    await menuItemsService.setSoldOut({
      id: catalog.friesId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      until: null,
    });

    await expect(
      lineItemsService.addLineItems({
        orderId: fixture.orderId,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        items: [{ menuItemId: catalog.friesId, quantity: 1 }],
      }),
    ).rejects.toThrow(/not orderable/);

    // Now order the burger, then edit the catalog: the order must not move.
    const line = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
      variantId: catalog.variantId,
    });

    await testDb
      .update(menuItems)
      .set({ basePrice: 9999, name: "Renamed Burger" })
      .where(eq(menuItems.id, catalog.burgerId));

    const aggregate = await ordersService.getOrderById({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
    });

    expect(aggregate.lineItems[0]).toMatchObject({
      itemName: "Classic Burger",
      unitPrice: 1400,
    });
    expect(aggregate.order).toMatchObject({ subtotal: 1400 });
    expect(aggregate.lineItems[0]?.id).toBe(line.id);
  });
});

describe("OrderLineItemsService corrections", () => {
  it("edits and removes pre-fire lines; refuses post-fire edits", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    const removable = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.friesId,
      quantity: 2,
    });
    const keeper = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
      quantity: 1,
    });

    const { lineItem: edited, order: afterEdit } =
      await lineItemsService.editLineItem({
        orderId: fixture.orderId,
        lineItemId: removable.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        quantity: 3,
        seatNumber: 2,
        note: "extra crispy",
      });
    expect(edited).toMatchObject({ quantity: 3, seatNumber: 2 });
    fixture.version = afterEdit?.version ?? fixture.version;

    const { order: afterRemove } = await lineItemsService.removeLineItem({
      orderId: fixture.orderId,
      lineItemId: removable.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
    });
    expect(afterRemove).toMatchObject({ subtotal: 1400 });
    fixture.version = afterRemove?.version ?? fixture.version;

    // Fire everything, then the frozen rules kick in.
    const { course } = await coursesService.createCourse({
      orderId: fixture.orderId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
      name: "Mains",
    });
    if (!course) throw new Error("course was not created");
    fixture.version += 1;

    await coursesService.fireCourse({
      orderId: fixture.orderId,
      courseId: course.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
    });
    fixture.version += 1;

    await expect(
      lineItemsService.editLineItem({
        orderId: fixture.orderId,
        lineItemId: keeper.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        quantity: 9,
      }),
    ).rejects.toThrow(/cannot be edited/);

    await expect(
      lineItemsService.removeLineItem({
        orderId: fixture.orderId,
        lineItemId: keeper.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
      }),
    ).rejects.toThrow(/voided, not deleted/);
  });

  it("voids and comps with reasons and drops them from totals", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    const fries = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.friesId,
      quantity: 1,
    });
    const burger = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
      quantity: 1,
    });

    const { order: afterVoid, lineItem: voided } =
      await lineItemsService.voidLineItem({
        orderId: fixture.orderId,
        lineItemId: fries.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        reason: "customer changed mind",
      });

    expect(voided).toMatchObject({
      status: "voided",
      voidedReason: "customer changed mind",
      voidedByUserId: tenant.user.id,
    });
    expect(afterVoid).toMatchObject({ subtotal: 1400, total: 1516 });
    fixture.version = afterVoid?.version ?? fixture.version;

    const { order: afterComp, lineItem: comped } =
      await lineItemsService.compLineItem({
        orderId: fixture.orderId,
        lineItemId: burger.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        reason: "burnt patty",
      });

    expect(comped).toMatchObject({ status: "comped", compedReason: "burnt patty" });
    expect(afterComp).toMatchObject({ subtotal: 0, total: 0 });
    fixture.version = afterComp?.version ?? fixture.version;

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, burger.id));
    expect(logs[0]).toMatchObject({
      action: "comped",
      entityType: "order_line_item",
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toContain("order.item.voided");
    expect(events.map((event) => event.type)).toContain("order.item.comped");

    // Frozen after the correction.
    await expect(
      lineItemsService.voidLineItem({
        orderId: fixture.orderId,
        lineItemId: burger.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        reason: "again",
      }),
    ).rejects.toThrow(/cannot be voided/);
  });

  it("enforces the optimistic-concurrency version on every mutation", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    await expect(
      lineItemsService.addLineItems({
        orderId: fixture.orderId,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version + 9,
        items: [{ menuItemId: catalog.friesId, quantity: 1 }],
      }),
    ).rejects.toThrow(/version mismatch/);
  });
});

describe("CoursesService", () => {
  it("fires a course, sweeps courseless lines, and flips the order to in_progress", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    const appetizer = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.friesId,
      courseId: null, // fire-with-next
    });
    const main = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
      courseId: null,
    });

    const { course: first, order: afterCreate } =
      await coursesService.createCourse({
        orderId: fixture.orderId,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        name: "Round 1",
      });
    if (!first) throw new Error("course was not created");
    fixture.version = afterCreate?.version ?? fixture.version;

    const { order: firedOrder, course: firedCourse } =
      await coursesService.fireCourse({
        orderId: fixture.orderId,
        courseId: first.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
      });

    expect(firedCourse).toMatchObject({
      name: "Round 1",
      position: 1,
      firedAt: expect.any(Date),
    });
    expect(firedOrder).toMatchObject({ status: "in_progress" });

    const aggregate = await ordersService.getOrderById({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
    });
    const statuses = aggregate.lineItems.map((line) => line.status);
    // The course had no assigned lines, but the courseless ones swept in.
    expect(statuses).toEqual(["fired", "fired"]);

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toContain("order.course.fired");

    void appetizer;
    void main;
  });

  it("refuses firing a draft, a fired course, or an empty course", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    const { course } = await coursesService.createCourse({
      orderId: fixture.orderId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
      name: "Nothing on it",
    });
    if (!course) throw new Error("course was not created");
    fixture.version += 1;

    await expect(
      coursesService.fireCourse({
        orderId: fixture.orderId,
        courseId: course.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
      }),
    ).rejects.toThrow(/nothing to fire/);

    const burger = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
    });

    await coursesService.fireCourse({
      orderId: fixture.orderId,
      courseId: course.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
    });
    fixture.version += 1;

    await expect(
      coursesService.fireCourse({
        orderId: fixture.orderId,
        courseId: course.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
      }),
    ).rejects.toThrow(/already fired/);

    void burger;
  });

  it("refuses firing from a draft order", async () => {
    const tenant = await createTenant(testDb);
    const { order } = await ordersService.createOrder({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      type: "takeaway",
      tableId: null,
      customerName: null,
      customerPhone: null,
      notes: null,
    });
    if (!order) throw new Error("order was not created");

    const { course } = await coursesService.createCourse({
      orderId: order.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: order.version,
      name: "Too early",
    });
    if (!course) throw new Error("course was not created");

    await expect(
      coursesService.fireCourse({
        orderId: order.id,
        courseId: course.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: order.version + 1,
      }),
    ).rejects.toThrow(/place it first/);
  });
});

describe("ChecksService", () => {
  it("splits lines onto a new check and merge folds an empty one back", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    const first = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
    });
    const second = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.friesId,
    });

    const { check: created, order: afterCreate } =
      await checksService.createCheck({
        orderId: fixture.orderId,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
      });
    expect(created).toMatchObject({ name: "Check 2", status: "open" });
    fixture.version = afterCreate?.version ?? fixture.version;

    // The fries start on the default check; split them off onto Check 2.
    const beforeAggregate = await ordersService.getOrderById({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
    });
    const sourceCheck = beforeAggregate.checks.find((check) =>
      check.lineItemIds.includes(second.id),
    );
    if (!sourceCheck) throw new Error("source check missing");

    const { check: splitCheck, order } = await checksService.splitCheck({
      orderId: fixture.orderId,
      checkId: sourceCheck.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
      lineItemIds: [second.id],
    });
    expect(splitCheck?.name).toBe("Check 3");
    expect(order).not.toBeNull();
    fixture.version = order?.version ?? fixture.version;

    // Assignment rows moved.
    const assignments = await testDb
      .select()
      .from(checkLineItems)
      .where(eq(checkLineItems.lineItemId, second.id));
    expect(assignments[0]?.checkId).toBe(splitCheck?.id);

    // Merge Check 3 (the fries) back into the check holding the burger —
    // fold it.
    const aggregate = await ordersService.getOrderById({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
    });
    const mergeTarget = aggregate.checks.find((check) =>
      check.lineItemIds.includes(first.id),
    );
    if (!mergeTarget || !splitCheck) throw new Error("checks missing");

    const { check: mergedInto } = await checksService.mergeCheck({
      orderId: fixture.orderId,
      checkId: mergeTarget.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
      otherCheckId: splitCheck.id,
    });
    expect(mergedInto?.id).toBe(mergeTarget.id);
    fixture.version += 1;

    const [folded] = await testDb
      .select()
      .from(checksTable)
      .where(eq(checksTable.id, splitCheck.id));
    expect(folded?.status).toBe("voided");

    const afterAggregate = await ordersService.getOrderById({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
    });
    const surviving = afterAggregate.checks.find(
      (check) => check.id === sourceCheck.id,
    );
    expect(surviving?.lineItemIds).toHaveLength(2);
  });

  it("transfers a line to another order and recomputes both", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const source = await createOpenOrder(tenant.workspace.id, tenant.user.id);
    const target = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    const movable = await addItem(
      tenant.workspace.id,
      tenant.user.id,
      source,
      {
        menuItemId: catalog.burgerId,
        quantity: 1,
      },
    );

    const { order: sourceAfter, targetOrder: targetAfter } =
      await checksService.transferLineItem({
        orderId: source.orderId,
        lineItemId: movable.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: source.version,
        targetOrderId: target.orderId,
      });

    expect(sourceAfter).toMatchObject({ subtotal: 0 });
    expect(targetAfter).toMatchObject({ subtotal: 1400 });

    const [moved] = await testDb
      .select()
      .from(orderLineItems)
      .where(eq(orderLineItems.id, movable.id));
    expect(moved?.orderId).toBe(target.orderId);

    // The target aggregate now owns the line.
    const targetAggregate = await ordersService.getOrderById({
      id: target.orderId,
      workspaceId: tenant.workspace.id,
    });
    expect(
      targetAggregate.checks.every(
        (check) => check.lineItemIds.includes(movable.id),
      ),
    ).toBe(true);
  });

  it("refuses splitting a check with lines it does not hold", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    const first = await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
    });

    const { check: other } = await checksService.createCheck({
      orderId: fixture.orderId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
    });
    fixture.version += 1;

    await expect(
      checksService.splitCheck({
        orderId: fixture.orderId,
        checkId: other?.id ?? "",
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        lineItemIds: [first.id],
      }),
    ).rejects.toThrow(/source check/);
  });
});

describe("OrderDiscountsService", () => {
  it("applies order-level and check-level discounts with caps", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
      quantity: 2,
    });

    const { discount, order } = await discountsService.addDiscount({
      orderId: fixture.orderId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
      type: "amount",
      value: 500,
      reason: "happy hour",
    });

    expect(discount).toMatchObject({ type: "amount", value: 500 });
    // subtotal 2800 - 500 = 2300; tax 2800*825/10000 = 231; total 2531.
    expect(order).toMatchObject({
      subtotal: 2800,
      discountTotal: 500,
      taxTotal: 231,
      total: 2531,
    });
    fixture.version = order?.version ?? fixture.version;

    // Cap: an amount discount larger than the subtotal clamps at the cap.
    await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.friesId,
    });
    const { order: capped } = await discountsService.addDiscount({
      orderId: fixture.orderId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
      type: "amount",
      value: 999999,
      reason: "over-generous",
    });
    // subtotal 3200 - capped 3200 = 0.
    expect(capped).toMatchObject({ discountTotal: 3200, total: 264 });

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(and(eq(activityLogs.entityType, "order_discount")));
    expect(logs.length).toBeGreaterThanOrEqual(2);

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toContain(
      "order.discount.applied",
    );
  });

  it("applies a percent discount to one check only", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
    });

    const aggregate = await ordersService.getOrderById({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
    });
    const defaultCheck = aggregate.checks[0];
    if (!defaultCheck) throw new Error("default check missing");

    const { order } = await discountsService.addDiscount({
      orderId: fixture.orderId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
      checkId: defaultCheck.id,
      type: "percent",
      value: 1000,
      reason: "manager: late food",
    });

    // Check-level discount: order snapshot unchanged (1400), check carries it.
    expect(order).toMatchObject({ discountTotal: 0, subtotal: 1400 });
    expect(defaultCheck.subtotal).toBe(1400);

    const afterAggregate = await ordersService.getOrderById({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
    });
    const discountedCheck = afterAggregate.checks[0];
    expect(discountedCheck).toMatchObject({ discountTotal: 140, total: 1376 });
  });

  it("refuses a discount over 100%", async () => {
    const tenant = await createTenant(testDb);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    await expect(
      discountsService.addDiscount({
        orderId: fixture.orderId,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
        type: "percent",
        value: 10001,
        reason: "too much",
      }),
    ).rejects.toThrow(/10000 basis points/);
  });
});

describe("order state machine edges", () => {
  it("refuses cancelling an order with fired items", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.burgerId,
    });

    const { course } = await coursesService.createCourse({
      orderId: fixture.orderId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
      name: "Mains",
    });
    fixture.version += 1;

    await coursesService.fireCourse({
      orderId: fixture.orderId,
      courseId: course?.id ?? "",
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
    });
    fixture.version += 1;

    await expect(
      ordersService.cancelOrder({
        id: fixture.orderId,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: fixture.version,
      }),
    ).rejects.toThrow(/void the fired items first/);
  });

  it("cancels an order with only unfired items", async () => {
    const tenant = await createTenant(testDb);
    const catalog = await seedCatalog(tenant.workspace.id, tenant.user.id);
    const fixture = await createOpenOrder(tenant.workspace.id, tenant.user.id);

    await addItem(tenant.workspace.id, tenant.user.id, fixture, {
      menuItemId: catalog.friesId,
    });

    const { order } = await ordersService.cancelOrder({
      id: fixture.orderId,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: fixture.version,
    });

    expect(order).toMatchObject({ status: "cancelled" });
  });

  it("seats the table through the full dine-in flow", async () => {
    const tenant = await createTenant(testDb);
    const { table } = await tablesService.createTable({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      name: "T9",
      seatCount: 4,
      sectionId: null,
      posX: null,
      posY: null,
    });
    if (!table) throw new Error("table was not created");

    await tablesService.seatTable({
      id: table.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      partySize: 2,
    });

    const { order } = await ordersService.createOrder({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      type: "dine_in",
      tableId: table.id,
      customerName: null,
      customerPhone: null,
      notes: null,
    });
    if (!order) throw new Error("order was not created");

    const { order: placed } = await ordersService.placeOrder({
      id: order.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: order.version,
    });
    expect(placed).toMatchObject({ status: "open" });
  });
});
