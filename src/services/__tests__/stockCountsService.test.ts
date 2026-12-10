import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { stockCountLines } from "../../db/schemas/stockCountLines";
import { stockMovements } from "../../db/schemas/stockMovements";
import { ConflictError } from "../../utils/ConflictError";
import { IngredientsService } from "../ingredientsService";
import { InventoryMovementsService } from "../inventoryMovementsService";
import { StockCountsService } from "../stockCountsService";

const ingredientsService = new IngredientsService(testDb);
const movementsService = new InventoryMovementsService(testDb);
const stockCountsService = new StockCountsService(testDb);

async function createIngredient(workspaceId: string, userId: string, name: string) {
  const { ingredient } = await ingredientsService.createIngredient({
    workspaceId,
    userId,
    name,
    baseUnit: "gram",
    costPerBaseUnit: 0,
  });

  if (!ingredient) {
    throw new Error(`ingredient "${name}" was not created`);
  }

  return ingredient;
}

describe("StockCountsService.createStockCount", () => {
  it("opens one count at a time per workspace", async () => {
    const { user, workspace } = await createTenant(testDb);

    const { count } = await stockCountsService.createStockCount({
      workspaceId: workspace.id,
      userId: user.id,
    });
    expect(count?.status).toBe("open");

    await expect(
      stockCountsService.createStockCount({
        workspaceId: workspace.id,
        userId: user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, count!.id));
    expect(logs[0]).toMatchObject({
      action: "created",
      entityType: "stock_count",
      workspaceId: workspace.id,
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    expect(events.map((event) => event.type)).toContain(
      "inventory.stock_count.created",
    );

    // Another workspace is unaffected.
    const other = await createTenant(testDb);
    const { count: otherCount } = await stockCountsService.createStockCount({
      workspaceId: other.workspace.id,
      userId: other.user.id,
    });
    expect(otherCount?.status).toBe("open");
  });
});

describe("StockCountsService.completeStockCount", () => {
  it("writes one variance movement per line and completes the count", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");
    const salt = await createIngredient(workspace.id, user.id, "Salt");

    // Ledger: flour +1000 then -100 waste -> theoretical 900. Salt: no
    // movements -> theoretical 0.
    await movementsService.recordMovement({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      type: "receipt",
      quantity: 1000,
      unit: "gram",
      actorUserId: user.id,
    });
    await movementsService.recordWaste({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      quantity: 100,
      unit: "gram",
      reason: "spilled",
      userId: user.id,
    });

    const { count } = await stockCountsService.createStockCount({
      workspaceId: workspace.id,
      userId: user.id,
    });

    const { count: completed } = await stockCountsService.completeStockCount({
      id: count!.id,
      workspaceId: workspace.id,
      userId: user.id,
      lines: [
        // Counted 950 -> variance +50.
        { ingredientId: flour.id, quantity: 950, unit: "gram" },
        // Counted exactly zero -> variance 0 (movement still written).
        { ingredientId: salt.id, quantity: 0, unit: "gram" },
      ],
    });

    expect(completed?.status).toBe("completed");
    expect(completed?.completedAt).not.toBeNull();

    const flourLine = completed?.lines.find(
      (line) => line.ingredientId === flour.id,
    );
    expect(flourLine).toMatchObject({
      theoretical: 900,
      variance: 50,
      countedQuantity: 950,
    });
    const saltLine = completed?.lines.find(
      (line) => line.ingredientId === salt.id,
    );
    expect(saltLine).toMatchObject({ theoretical: 0, variance: 0 });

    const lines = await testDb
      .select()
      .from(stockCountLines)
      .where(eq(stockCountLines.stockCountId, count!.id));
    expect(lines).toHaveLength(2);

    const movements = await testDb
      .select()
      .from(stockMovements)
      .where(eq(stockMovements.sourceId, count!.id));
    expect(movements.map((row) => row.type)).toEqual([
      "count_adjustment",
      "count_adjustment",
    ]);
    expect(movements.map((row) => row.quantity)).toEqual([50, 0]);
    expect(movements.every((row) => row.sourceType === "stock_count")).toBe(
      true,
    );

    // The projection lands on the counted reality.
    const { stock } = await movementsService.getStockLevels({
      filters: { workspaceId: workspace.id },
    });
    expect(stock.find((row) => row.id === flour.id)?.onHand).toBe(950);

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    const types = events.map((event) => event.type);
    expect(types).toContain("inventory.movement.recorded");
    expect(types).toContain("inventory.stock_count.completed");

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, count!.id))
      .orderBy(activityLogs.id);
    expect(logs.map((log) => log.action)).toEqual(["created", "completed"]);
  });

  it("refuses completion of a missing or non-open count, and validates lines", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    const { count } = await stockCountsService.createStockCount({
      workspaceId: workspace.id,
      userId: user.id,
    });

    // Duplicate line ingredient.
    await expect(
      stockCountsService.completeStockCount({
        id: count!.id,
        workspaceId: workspace.id,
        userId: user.id,
        lines: [
          { ingredientId: flour.id, quantity: 1, unit: "gram" },
          { ingredientId: flour.id, quantity: 2, unit: "gram" },
        ],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // A unit without a conversion.
    await expect(
      stockCountsService.completeStockCount({
        id: count!.id,
        workspaceId: workspace.id,
        userId: user.id,
        lines: [{ ingredientId: flour.id, quantity: 1, unit: "sack" }],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Unknown count id.
    const { count: missing } = await stockCountsService.completeStockCount({
      id: "00000000-0000-4000-8000-0000000000aa",
      workspaceId: workspace.id,
      userId: user.id,
      lines: [{ ingredientId: flour.id, quantity: 1, unit: "gram" }],
    });
    expect(missing).toBeNull();

    // Completing flips the status; a second completion is refused.
    await stockCountsService.completeStockCount({
      id: count!.id,
      workspaceId: workspace.id,
      userId: user.id,
      lines: [{ ingredientId: flour.id, quantity: 10, unit: "gram" }],
    });

    await expect(
      stockCountsService.completeStockCount({
        id: count!.id,
        workspaceId: workspace.id,
        userId: user.id,
        lines: [{ ingredientId: flour.id, quantity: 10, unit: "gram" }],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // A count of another workspace is invisible.
    const other = await createTenant(testDb);
    const { count: otherCount } = await stockCountsService.createStockCount({
      workspaceId: other.workspace.id,
      userId: other.user.id,
    });
    const { count: foreign } = await stockCountsService.completeStockCount({
      id: otherCount!.id,
      workspaceId: workspace.id,
      userId: user.id,
      lines: [{ ingredientId: flour.id, quantity: 1, unit: "gram" }],
    });
    expect(foreign).toBeNull();
  });
});
