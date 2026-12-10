import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { testDb } from "../../db/__tests__/helpers/db";
import {
  createTenant,
  createTestUser,
} from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { ingredients } from "../../db/schemas/ingredients";
import { menuItems } from "../../db/schemas/menuItems";
import { parLevels } from "../../db/schemas/parLevels";
import { recipeIngredients } from "../../db/schemas/recipeIngredients";
import { recipes } from "../../db/schemas/recipes";
import { ConflictError } from "../../utils/ConflictError";
import { NotFoundError } from "../../utils/NotFoundError";
import { IngredientsService } from "../ingredientsService";
import { InventoryMovementsService } from "../inventoryMovementsService";
import { RecipesService } from "../recipesService";

const ingredientsService = new IngredientsService(testDb);
const movementsService = new InventoryMovementsService(testDb);
const recipesService = new RecipesService(testDb);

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
    costPerBaseUnit: 10,
  });

  if (!ingredient) {
    throw new Error(`ingredient "${name}" was not created`);
  }

  return ingredient;
}

describe("IngredientsService.createIngredient", () => {
  it("creates the ingredient with audit and event rows", async () => {
    const { user, organization, workspace } = await createTenant(testDb);

    const flour = await createIngredient(workspace.id, user.id, "Flour");

    expect(flour.workspaceId).toBe(workspace.id);
    expect(flour.baseUnit).toBe("gram");
    expect(flour.costPerBaseUnit).toBe(10);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, flour.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: "created",
      entityType: "ingredient",
      organizationId: organization.id,
      workspaceId: workspace.id,
      actorUserId: user.id,
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    expect(events.map((event) => event.type)).toEqual([
      "inventory.ingredient.created",
    ]);
    expect(events[0]?.payload).toEqual({ ingredientId: flour.id });
  });

  it("raises ConflictError for a duplicate name and NotFoundError for a foreign supplier", async () => {
    const { user, workspace } = await createTenant(testDb);
    await createIngredient(workspace.id, user.id, "Flour");

    expect(
      ingredientsService.createIngredient({
        workspaceId: workspace.id,
        userId: user.id,
        name: "Flour",
        baseUnit: "gram",
        costPerBaseUnit: 0,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      ingredientsService.createIngredient({
        workspaceId: workspace.id,
        userId: user.id,
        name: "Salt",
        baseUnit: "gram",
        costPerBaseUnit: 0,
        supplierId: "00000000-0000-4000-8000-0000000000aa",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("returns null when the workspace does not exist", async () => {
    const owner = await createTestUser(testDb);

    const { ingredient } = await ingredientsService.createIngredient({
      workspaceId: "00000000-0000-4000-8000-000000000001",
      userId: owner.id,
      name: "Nowhere",
      baseUnit: "gram",
      costPerBaseUnit: 0,
    });

    expect(ingredient).toBeNull();
  });
});

describe("IngredientsService.updateIngredient", () => {
  it("writes the audit diff and event", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    const { ingredient } = await ingredientsService.updateIngredient({
      id: flour.id,
      workspaceId: workspace.id,
      userId: user.id,
      costPerBaseUnit: 12,
    });

    expect(ingredient?.costPerBaseUnit).toBe(12);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, flour.id));
    const updateLogs = logs.filter((log) => log.action === "updated");
    expect(updateLogs).toHaveLength(1);
    expect(updateLogs[0]?.changes).toEqual({
      costPerBaseUnit: { from: 10, to: 12 },
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "inventory.ingredient.created",
      "inventory.ingredient.updated",
    ]);
  });

  it("refuses a base unit change while movements exist", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    await movementsService.recordAdjustment({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      quantity: 100,
      unit: "gram",
      reason: "opening stock",
      userId: user.id,
    });

    await expect(
      ingredientsService.updateIngredient({
        id: flour.id,
        workspaceId: workspace.id,
        userId: user.id,
        baseUnit: "ml",
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns null for another workspace's ingredient", async () => {
    const { user, workspace } = await createTenant(testDb);
    const other = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    const { ingredient } = await ingredientsService.updateIngredient({
      id: flour.id,
      workspaceId: other.workspace.id,
      userId: other.user.id,
      name: "Hijacked",
    });

    expect(ingredient).toBeNull();
  });
});

describe("IngredientsService.deleteIngredient", () => {
  it("hard-deletes an unreferenced ingredient", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    const { ingredient } = await ingredientsService.deleteIngredient({
      id: flour.id,
      workspaceId: workspace.id,
      userId: user.id,
    });

    expect(ingredient?.id).toBe(flour.id);

    const rows = await testDb
      .select()
      .from(ingredients)
      .where(eq(ingredients.id, flour.id));
    expect(rows).toHaveLength(0);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, flour.id))
      .orderBy(activityLogs.id);
    expect(logs.map((log) => log.action)).toEqual(["created", "deleted"]);
  });

  it("archives when a movement references the ingredient", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    await movementsService.recordWaste({
      workspaceId: workspace.id,
      ingredientId: flour.id,
      quantity: 5,
      unit: "gram",
      reason: "spilled",
      userId: user.id,
    });

    const { ingredient } = await ingredientsService.deleteIngredient({
      id: flour.id,
      workspaceId: workspace.id,
      userId: user.id,
    });

    expect(ingredient?.isActive).toBe(false);

    const rows = await testDb
      .select()
      .from(ingredients)
      .where(eq(ingredients.id, flour.id));
    expect(rows).toHaveLength(1);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, flour.id))
      .orderBy(activityLogs.id);
    expect(logs.map((log) => log.action)).toEqual(["created", "archived"]);

    // Archiving again is a no-op without a new audit row.
    await ingredientsService.deleteIngredient({
      id: flour.id,
      workspaceId: workspace.id,
      userId: user.id,
    });
    const logsAfter = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, flour.id));
    expect(logsAfter).toHaveLength(2);
  });

  it("archives when a recipe line still references the ingredient (FK fallback)", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    const [item] = await testDb
      .insert(menuItems)
      .values({
        workspaceId: workspace.id,
        name: "Bread",
        basePrice: 500,
      })
      .returning();

    if (!item) {
      throw new Error("menu item was not created");
    }

    await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      yieldQty: 1,
      ingredients: [
        { ingredientId: flour.id, quantity: 500, unit: "gram" },
      ],
    });

    const [recipeRow] = await testDb
      .select()
      .from(recipes)
      .where(eq(recipes.menuItemId, item.id));

    if (!recipeRow) {
      throw new Error("recipe row was not found");
    }

    const lineCount = await testDb
      .select()
      .from(recipeIngredients)
      .where(eq(recipeIngredients.recipeId, recipeRow.id));
    expect(lineCount).toHaveLength(1);

    const { ingredient } = await ingredientsService.deleteIngredient({
      id: flour.id,
      workspaceId: workspace.id,
      userId: user.id,
    });

    expect(ingredient?.isActive).toBe(false);

    const rows = await testDb
      .select()
      .from(ingredients)
      .where(eq(ingredients.id, flour.id));
    expect(rows).toHaveLength(1);
  });
});

describe("IngredientsService par levels", () => {
  it("replaces the configuration (upsert + delete missing) with audit rows", async () => {
    const { user, workspace } = await createTenant(testDb);
    const flour = await createIngredient(workspace.id, user.id, "Flour");
    const salt = await createIngredient(workspace.id, user.id, "Salt");
    const oil = await createIngredient(workspace.id, user.id, "Olive Oil");

    await ingredientsService.replaceParLevels({
      workspaceId: workspace.id,
      userId: user.id,
      levels: [
        { ingredientId: flour.id, parQuantity: 1000, reorderThreshold: 250 },
        { ingredientId: salt.id, parQuantity: 500, reorderThreshold: 100 },
      ],
    });

    const afterFirst = await testDb
      .select()
      .from(parLevels)
      .where(eq(parLevels.workspaceId, workspace.id));
    expect(afterFirst).toHaveLength(2);

    await ingredientsService.replaceParLevels({
      workspaceId: workspace.id,
      userId: user.id,
      levels: [
        // Flour keeps its values (unchanged -> no new audit row); salt's
        // threshold moves; oil is added; flour is dropped from the list?
        // No — keep flour, drop salt, add oil.
        { ingredientId: flour.id, parQuantity: 1000, reorderThreshold: 250 },
        { ingredientId: oil.id, parQuantity: 200, reorderThreshold: 50 },
      ],
    });

    const afterSecond = await testDb
      .select()
      .from(parLevels)
      .where(eq(parLevels.workspaceId, workspace.id));
    expect(afterSecond.map((row) => row.ingredientId).sort()).toEqual(
      [flour.id, oil.id].sort(),
    );
    expect(
      afterSecond.find((row) => row.ingredientId === oil.id)?.reorderThreshold,
    ).toBe(50);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.workspaceId, workspace.id));
    const parLogs = logs.filter((log) => log.entityType === "par_level");
    // First replace: 2 created. Second: oil created, salt deleted, flour
    // unchanged (no row).
    expect(parLogs.map((log) => log.action).sort()).toEqual([
      "created",
      "created",
      "created",
      "deleted",
    ]);
  });

  it("raises NotFoundError for an ingredient of another workspace", async () => {
    const { user, workspace } = await createTenant(testDb);
    const other = await createTenant(testDb);
    const foreign = await createIngredient(
      other.workspace.id,
      other.user.id,
      "Foreign",
    );

    await expect(
      ingredientsService.replaceParLevels({
        workspaceId: workspace.id,
        userId: user.id,
        levels: [
          { ingredientId: foreign.id, parQuantity: 10, reorderThreshold: 5 },
        ],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
