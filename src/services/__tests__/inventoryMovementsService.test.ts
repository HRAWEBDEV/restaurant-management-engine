import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { domainEvents } from "../../db/schemas/domainEvents";
import { stockMovements } from "../../db/schemas/stockMovements";
import { ConflictError } from "../../utils/ConflictError";
import { NotFoundError } from "../../utils/NotFoundError";
import { IngredientsService } from "../ingredientsService";
import { InventoryMovementsService } from "../inventoryMovementsService";
import { UnitConversionsService } from "../unitConversionsService";

const ingredientsService = new IngredientsService(testDb);
const movementsService = new InventoryMovementsService(testDb);
const conversionsService = new UnitConversionsService(testDb);

async function createIngredient(
  workspaceId: string,
  userId: string,
  name: string,
  baseUnit: "gram" | "ml" | "each" = "gram",
) {
  const { ingredient } = await ingredientsService.createIngredient({
    workspaceId,
    userId,
    name,
    baseUnit,
    costPerBaseUnit: 0,
  });

  if (!ingredient) {
    throw new Error(`ingredient "${name}" was not created`);
  }

  return ingredient;
}

describe("InventoryMovementsService.recordMovement", () => {
  it("normalizes quantities into the base unit through explicit conversions", async () => {
    const { user, workspace } = await createTenant(testDb);
    const eggs = await createIngredient(workspace.id, user.id, "Eggs", "each");

    await conversionsService.createConversion({
      workspaceId: workspace.id,
      userId: user.id,
      fromUnit: "case",
      toUnit: "each",
      factor: 24,
    });

    const { movement } = await movementsService.recordMovement({
      workspaceId: workspace.id,
      ingredientId: eggs.id,
      type: "receipt",
      quantity: 2,
      unit: "case",
      sourceType: "purchase_order",
      sourceId: "00000000-0000-4000-8000-0000000000aa",
      actorUserId: user.id,
    });

    expect(movement.quantity).toBe(48);
    expect(movement.unit).toBe("each");
    expect(movement.type).toBe("receipt");

    const { stock } = await movementsService.getStockLevels({
      filters: { workspaceId: workspace.id },
    });
    expect(stock.find((row) => row.id === eggs.id)?.onHand).toBe(48);
  });

  it("raises ConflictError for a unit pair without a conversion and NotFoundError for a foreign ingredient", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");
    const other = await createTenant(testDb);
    const foreign = await createIngredient(
      other.workspace.id,
      other.user.id,
      "Foreign",
    );

    await expect(
      movementsService.recordMovement({
        workspaceId: workspace.id,
        ingredientId: flour.id,
        type: "receipt",
        quantity: 1,
        unit: "case",
        actorUserId: user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      movementsService.recordMovement({
        workspaceId: workspace.id,
        ingredientId: foreign.id,
        type: "receipt",
        quantity: 1,
        unit: "gram",
        actorUserId: user.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("applies the type's sign: waste depletes, adjustments keep theirs", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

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
    await movementsService.recordAdjustment({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      quantity: -50,
      unit: "gram",
      reason: "correction",
      userId: user.id,
    });

    const rows = await testDb
      .select()
      .from(stockMovements)
      .where(eq(stockMovements.ingredientId, flour.id));
    expect(rows.map((row) => row.type)).toEqual([
      "receipt",
      "waste",
      "manual_adjustment",
    ]);
    expect(rows.map((row) => row.quantity)).toEqual([1000, -100, -50]);

    const { stock } = await movementsService.getStockLevels({
      filters: { workspaceId: workspace.id },
    });
    expect(stock.find((row) => row.id === flour.id)?.onHand).toBe(850);
  });

  it("refuses a non-positive magnitude on the signed types", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    await expect(
      movementsService.recordMovement({
        workspaceId: workspace.id,
        ingredientId: flour.id,
        type: "waste",
        quantity: -5,
        unit: "gram",
        actorUserId: user.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("writes one movement event per row, keyed by ingredient and seq", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    const { movement } = await movementsService.recordWaste({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      quantity: 10,
      unit: "gram",
      reason: "spilled",
      userId: user.id,
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "inventory.ingredient.created",
      "inventory.movement.recorded",
    ]);
    expect(events[1]?.payload).toEqual({
      ingredientId: flour.id,
      movementSeq: movement.seq,
    });
    expect(events[1]?.actorUserId).toBe(user.id);
  });
});

describe("InventoryMovementsService.getStockLevels", () => {
  it("projects on-hand per ingredient and filters below-par rows", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");
    const salt = await createIngredient(workspace.id, user.id, "Salt");
    const oil = await createIngredient(workspace.id, user.id, "Olive Oil", "ml");

    await movementsService.recordMovement({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      type: "receipt",
      quantity: 100,
      unit: "gram",
      actorUserId: user.id,
    });
    // Salt: below its threshold. Oil: above. Flour: no par row.
    await movementsService.recordMovement({
      workspaceId: workspace.id,
      ingredientId: salt.id,
      type: "receipt",
      quantity: 5,
      unit: "gram",
      actorUserId: user.id,
    });
    await movementsService.recordMovement({
      workspaceId: workspace.id,
      ingredientId: oil.id,
      type: "receipt",
      quantity: 500,
      unit: "ml",
      actorUserId: user.id,
    });

    await ingredientsService.replaceParLevels({
      workspaceId: workspace.id,
      userId: user.id,
      levels: [
        { ingredientId: salt.id, parQuantity: 50, reorderThreshold: 10 },
        { ingredientId: oil.id, parQuantity: 800, reorderThreshold: 100 },
      ],
    });

    const { stock } = await movementsService.getStockLevels({
      filters: { workspaceId: workspace.id },
    });

    const byId = new Map(stock.map((row) => [row.name, row]));
    expect(byId.get("Flour")?.onHand).toBe(100);
    expect(byId.get("Flour")?.parQuantity).toBeNull();
    expect(byId.get("Salt")?.onHand).toBe(5);
    expect(byId.get("Salt")?.reorderThreshold).toBe(10);
    expect(byId.get("Olive Oil")?.onHand).toBe(500);

    const { stock: belowPar } = await movementsService.getStockLevels({
      filters: { workspaceId: workspace.id, belowPar: "true" },
    });
    expect(belowPar.map((row) => row.name)).toEqual(["Salt"]);
  });

  it("includes archived ingredients — their stock is still real", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    await movementsService.recordMovement({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      type: "receipt",
      quantity: 40,
      unit: "gram",
      actorUserId: user.id,
    });
    await ingredientsService.deleteIngredient({
      id: flour.id,
      workspaceId: workspace.id,
      userId: user.id,
    });

    const { stock } = await movementsService.getStockLevels({
      filters: { workspaceId: workspace.id },
    });
    const archived = stock.find((row) => row.id === flour.id);
    expect(archived?.isActive).toBe(false);
    expect(archived?.onHand).toBe(40);
  });

  it("scopes the projection to the workspace", async () => {
    const { user, workspace } = await createTenant(testDb);
    const other = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");
    await createIngredient(other.workspace.id, other.user.id, "Foreign");

    await movementsService.recordMovement({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      type: "receipt",
      quantity: 10,
      unit: "gram",
      actorUserId: user.id,
    });

    const { stock } = await movementsService.getStockLevels({
      filters: { workspaceId: other.workspace.id },
    });
    expect(stock.map((row) => row.name)).toEqual(["Foreign"]);
    expect(stock[0]?.onHand).toBe(0);
  });
});
