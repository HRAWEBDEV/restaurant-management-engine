import { describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { purchaseOrderLines } from "../../db/schemas/purchaseOrderLines";
import { purchaseOrders } from "../../db/schemas/purchaseOrders";
import { stockMovements } from "../../db/schemas/stockMovements";
import { suppliers } from "../../db/schemas/suppliers";
import { ConflictError } from "../../utils/ConflictError";
import { NotFoundError } from "../../utils/NotFoundError";
import { SuppliersService } from "../suppliersService";
import { IngredientsService } from "../ingredientsService";
import { UnitConversionsService } from "../unitConversionsService";
import { PurchaseOrdersService } from "../purchaseOrdersService";

const suppliersService = new SuppliersService(testDb);
const ingredientsService = new IngredientsService(testDb);
const conversionsService = new UnitConversionsService(testDb);
const purchaseOrdersService = new PurchaseOrdersService(testDb);

/** Creates a supplier and two ingredients (one case-ordered). */
async function createFixtures(workspaceId: string, userId: string) {
  const { supplier } = await suppliersService.createSupplier({
    workspaceId,
    userId,
    name: "Acme Foods",
  });

  const { ingredient: eggs } = await ingredientsService.createIngredient({
    workspaceId,
    userId,
    name: "Eggs",
    baseUnit: "each",
    costPerBaseUnit: 0,
  });
  const { ingredient: flour } = await ingredientsService.createIngredient({
    workspaceId,
    userId,
    name: "Flour",
    baseUnit: "gram",
    costPerBaseUnit: 0,
  });

  await conversionsService.createConversion({
    workspaceId,
    userId,
    fromUnit: "case",
    toUnit: "each",
    factor: 24,
  });

  return { supplier: supplier!, eggs: eggs!, flour: flour! };
}

async function createOrder(
  workspaceId: string,
  userId: string,
  supplierId: string,
  eggsId: string,
) {
  const { purchaseOrder } = await purchaseOrdersService.createPurchaseOrder({
    workspaceId,
    userId,
    supplierId,
    lines: [
      { ingredientId: eggsId, quantity: 2, unit: "case", unitCost: 4800 },
    ],
  });

  if (!purchaseOrder) {
    throw new Error("purchase order was not created");
  }

  return purchaseOrder;
}

describe("PurchaseOrdersService.createPurchaseOrder", () => {
  it("creates a draft order with its lines, audit row, and event", async () => {
    const { user, workspace } = await createTenant(testDb);
    const { supplier, eggs } = await createFixtures(workspace.id, user.id);

    const order = await createOrder(workspace.id, user.id, supplier.id, eggs.id);

    expect(order.status).toBe("draft");
    expect(order.supplierName).toBe("Acme Foods");
    expect(order.lines).toHaveLength(1);
    expect(order.lines[0]).toMatchObject({
      ingredientId: eggs.id,
      quantity: 2,
      unit: "case",
      unitCost: 4800,
      receivedQuantity: 0,
    });

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, order.id));
    expect(logs[0]).toMatchObject({
      action: "created",
      entityType: "purchase_order",
      workspaceId: workspace.id,
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    expect(
      events.some(
        (event) =>
          event.type === "inventory.purchase_order.created" &&
          event.payload.purchaseOrderId === order.id,
      ),
    ).toBe(true);
  });

  it("validates the referenced rows and conversions", async () => {
    const { user, workspace } = await createTenant(testDb);
    const { supplier, eggs, flour } = await createFixtures(workspace.id, user.id);

    await expect(
      purchaseOrdersService.createPurchaseOrder({
        workspaceId: workspace.id,
        userId: user.id,
        supplierId: "00000000-0000-4000-8000-0000000000aa",
        lines: [{ ingredientId: eggs.id, quantity: 1, unit: "case", unitCost: 1 }],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    await expect(
      purchaseOrdersService.createPurchaseOrder({
        workspaceId: workspace.id,
        userId: user.id,
        supplierId: supplier.id,
        lines: [
          { ingredientId: eggs.id, quantity: 1, unit: "case", unitCost: 1 },
          { ingredientId: eggs.id, quantity: 1, unit: "case", unitCost: 1 },
        ],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      purchaseOrdersService.createPurchaseOrder({
        workspaceId: workspace.id,
        userId: user.id,
        supplierId: supplier.id,
        lines: [{ ingredientId: flour.id, quantity: 1, unit: "sack", unitCost: 1 }],
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("PurchaseOrdersService lifecycle", () => {
  it("walks draft -> sent -> received (partial) -> closed with movements", async () => {
    const { user, workspace } = await createTenant(testDb);
    const { supplier, eggs } = await createFixtures(workspace.id, user.id);
    const order = await createOrder(workspace.id, user.id, supplier.id, eggs.id);

    const sent = await purchaseOrdersService.sendPurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
    });
    expect(sent.purchaseOrder?.status).toBe("sent");

    // Receiving before sending would have been refused; now receive one
    // case of the two ordered.
    const received = await purchaseOrdersService.receivePurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
      lines: [{ lineId: order.lines[0]!.id, quantity: 1 }],
    });
    expect(received.purchaseOrder?.status).toBe("received");
    expect(received.purchaseOrder?.receivedAt).not.toBeNull();
    expect(received.purchaseOrder?.lines[0]?.receivedQuantity).toBe(1);

    const { purchaseOrders } = await purchaseOrdersService.getPurchaseOrders({
      filters: { workspaceId: workspace.id },
    });
    expect(purchaseOrders).toHaveLength(1);

    // Partial receives continue until closed: the second case lands.
    const again = await purchaseOrdersService.receivePurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
      lines: [{ lineId: order.lines[0]!.id, quantity: 1 }],
    });
    expect(again.purchaseOrder?.lines[0]?.receivedQuantity).toBe(2);

    const closed = await purchaseOrdersService.closePurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
    });
    expect(closed.purchaseOrder?.status).toBe("closed");

    await expect(
      purchaseOrdersService.receivePurchaseOrder({
        id: order.id,
        workspaceId: workspace.id,
        userId: user.id,
        lines: [{ lineId: order.lines[0]!.id, quantity: 1 }],
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("writes receipt movements through the ledger with normalized costs", async () => {
    const { user, workspace } = await createTenant(testDb);
    const { supplier, eggs } = await createFixtures(workspace.id, user.id);
    const order = await createOrder(workspace.id, user.id, supplier.id, eggs.id);

    await purchaseOrdersService.sendPurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
    });
    await purchaseOrdersService.receivePurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
      lines: [{ lineId: order.lines[0]!.id, quantity: 2 }],
    });

    const movements = await testDb
      .select()
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.workspaceId, workspace.id),
          eq(stockMovements.ingredientId, eggs.id),
        ),
      );

    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      type: "receipt",
      unit: "each",
      // 2 case = 48 each; per-base cost 4800/24 = 200.
      quantity: 48,
      unitCost: 200,
      sourceType: "purchase_order",
      sourceId: order.id,
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    const types = events.map((event) => event.type);
    expect(types).toContain("inventory.movement.recorded");
    expect(types).toContain("inventory.purchase_order.received");
  });

  it("refuses illegal transitions and validates received lines", async () => {
    const { user, workspace } = await createTenant(testDb);
    const { supplier, eggs } = await createFixtures(workspace.id, user.id);
    const order = await createOrder(workspace.id, user.id, supplier.id, eggs.id);

    // draft cannot receive or close
    await expect(
      purchaseOrdersService.receivePurchaseOrder({
        id: order.id,
        workspaceId: workspace.id,
        userId: user.id,
        lines: [{ lineId: order.lines[0]!.id, quantity: 1 }],
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      purchaseOrdersService.closePurchaseOrder({
        id: order.id,
        workspaceId: workspace.id,
        userId: user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // draft can cancel; a cancelled order cannot move anywhere
    const cancelled = await purchaseOrdersService.cancelPurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
    });
    expect(cancelled.purchaseOrder?.status).toBe("cancelled");

    await expect(
      purchaseOrdersService.sendPurchaseOrder({
        id: order.id,
        workspaceId: workspace.id,
        userId: user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // A received line of another order is not accepted — the other order
    // must be sent first, otherwise the status guard fires before the line
    // validation.
    const other = await createTenant(testDb);
    const otherFixtures = await createFixtures(
      other.workspace.id,
      other.user.id,
    );
    const otherOrder = await createOrder(
      other.workspace.id,
      other.user.id,
      otherFixtures.supplier.id,
      otherFixtures.eggs.id,
    );
    await purchaseOrdersService.sendPurchaseOrder({
      id: otherOrder.id,
      workspaceId: other.workspace.id,
      userId: other.user.id,
    });

    await expect(
      purchaseOrdersService.receivePurchaseOrder({
        id: otherOrder.id,
        workspaceId: other.workspace.id,
        userId: other.user.id,
        lines: [{ lineId: order.lines[0]!.id, quantity: 1 }],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    // supplier scoping: the PO of another workspace is invisible
    const foreign = await purchaseOrdersService.getPurchaseOrderById({
      id: otherOrder.id,
      workspaceId: workspace.id,
    });
    expect(foreign.purchaseOrder).toBeNull();
  });

  it("audits every transition with the status change in the diff", async () => {
    const { user, workspace } = await createTenant(testDb);
    const { supplier, eggs } = await createFixtures(workspace.id, user.id);
    const order = await createOrder(workspace.id, user.id, supplier.id, eggs.id);

    await purchaseOrdersService.sendPurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
    });
    await purchaseOrdersService.receivePurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
      lines: [{ lineId: order.lines[0]!.id, quantity: 1 }],
    });
    await purchaseOrdersService.closePurchaseOrder({
      id: order.id,
      workspaceId: workspace.id,
      userId: user.id,
    });

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, order.id))
      .orderBy(activityLogs.id);
    expect(logs.map((log) => log.action)).toEqual([
      "created",
      "sent",
      "received",
      "closed",
    ]);
    expect(logs[2]?.changes).toEqual({
      status: { from: "sent", to: "received" },
    });
  });

  it("keeps the supplier referenced (restrict) and lines cascade with the order", async () => {
    const { user, workspace } = await createTenant(testDb);
    const { supplier, eggs } = await createFixtures(workspace.id, user.id);
    const order = await createOrder(workspace.id, user.id, supplier.id, eggs.id);

    // Direct supplier deletes are refused by the restrict FK (suppliers are
    // deactivated through PATCH instead).
    let restrictError: unknown;
    try {
      await testDb.delete(suppliers).where(eq(suppliers.id, supplier.id));
    } catch (error) {
      restrictError = error;
    }
    expect(restrictError).toBeDefined();

    // Deleting the order itself cascades its lines away.
    await testDb
      .delete(purchaseOrders)
      .where(eq(purchaseOrders.id, order.id));
    const lines = await testDb
      .select()
      .from(purchaseOrderLines)
      .where(eq(purchaseOrderLines.purchaseOrderId, order.id));
    expect(lines).toHaveLength(0);
  });
});
