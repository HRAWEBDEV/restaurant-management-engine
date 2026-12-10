import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { itemVariants } from "../../db/schemas/itemVariants";
import { menuItems } from "../../db/schemas/menuItems";
import { recipeIngredients } from "../../db/schemas/recipeIngredients";
import { ConflictError } from "../../utils/ConflictError";
import { NotFoundError } from "../../utils/NotFoundError";
import { IngredientsService } from "../ingredientsService";
import { RecipesService } from "../recipesService";

const ingredientsService = new IngredientsService(testDb);
const recipesService = new RecipesService(testDb);

async function createItem(workspaceId: string, name: string) {
  const [item] = await testDb
    .insert(menuItems)
    .values({ workspaceId, name, basePrice: 1000 })
    .returning();

  if (!item) {
    throw new Error("menu item was not created");
  }

  return item;
}

async function createIngredient(
  workspaceId: string,
  userId: string,
  name: string,
  cost: number,
) {
  const { ingredient } = await ingredientsService.createIngredient({
    workspaceId,
    userId,
    name,
    baseUnit: "gram",
    costPerBaseUnit: cost,
  });

  if (!ingredient) {
    throw new Error(`ingredient "${name}" was not created`);
  }

  return ingredient;
}

describe("RecipesService.createRecipe", () => {
  it("creates version 1 with cost snapshots, audit, and event", async () => {
    const { user, workspace } = await createTenant(testDb);
    const item = await createItem(workspace.id, "Burger");
    const beef = await createIngredient(workspace.id, user.id, "Beef", 20);

    const { recipe } = await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      yieldQty: 2,
      ingredients: [
        { ingredientId: beef.id, quantity: 150, unit: "gram", wastePercent: 5 },
      ],
    });

    expect(recipe?.version).toBe(1);
    expect(recipe?.isCurrent).toBe(true);
    expect(recipe?.menuItemName).toBe("Burger");
    expect(recipe?.lines).toHaveLength(1);
    expect(recipe?.lines[0]).toMatchObject({
      ingredientId: beef.id,
      ingredientName: "Beef",
      quantity: 150,
      unit: "gram",
      wastePercent: 5,
      costPerBaseUnit: 20,
    });

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, recipe!.id));
    expect(logs[0]).toMatchObject({
      action: "created",
      entityType: "recipe",
      workspaceId: workspace.id,
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    expect(events.map((event) => event.type)).toContain(
      "inventory.recipe.created",
    );
  });

  it("bumps the version and flips is_current on the next create", async () => {
    const { user, workspace } = await createTenant(testDb);
    const item = await createItem(workspace.id, "Burger");
    const beef = await createIngredient(workspace.id, user.id, "Beef", 20);

    const first = await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      yieldQty: 1,
      ingredients: [{ ingredientId: beef.id, quantity: 100, unit: "gram" }],
    });
    const second = await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      yieldQty: 2,
      ingredients: [{ ingredientId: beef.id, quantity: 120, unit: "gram" }],
    });

    expect(second.recipe?.version).toBe(2);

    const { recipe: rereadFirst } = await recipesService.getRecipeById({
      id: first.recipe!.id,
      workspaceId: workspace.id,
    });
    expect(rereadFirst?.isCurrent).toBe(false);
    expect(rereadFirst?.lines[0]?.quantity).toBe(100);
  });

  it("keeps variant scopes independent and validates the variant", async () => {
    const { user, workspace } = await createTenant(testDb);
    const item = await createItem(workspace.id, "Burger");
    const beef = await createIngredient(workspace.id, user.id, "Beef", 20);

    const [variant] = await testDb
      .insert(itemVariants)
      .values({
        menuItemId: item.id,
        name: "Double",
        priceDelta: 300,
        isDefault: false,
      })
      .returning();

    if (!variant) {
      throw new Error("variant was not created");
    }

    const base = await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      yieldQty: 1,
      ingredients: [{ ingredientId: beef.id, quantity: 100, unit: "gram" }],
    });
    const double = await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      variantId: variant.id,
      yieldQty: 1,
      ingredients: [{ ingredientId: beef.id, quantity: 200, unit: "gram" }],
    });

    // Both scopes have their own version 1 and both are current.
    expect(base.recipe?.version).toBe(1);
    expect(double.recipe?.version).toBe(1);
    expect(base.recipe?.isCurrent).toBe(true);
    expect(double.recipe?.isCurrent).toBe(true);

    // A variant of another item is refused.
    const otherItem = await createItem(workspace.id, "Hotdog");
    await expect(
      recipesService.createRecipe({
        workspaceId: workspace.id,
        userId: user.id,
        menuItemId: otherItem.id,
        variantId: variant.id,
        yieldQty: 1,
        ingredients: [{ ingredientId: beef.id, quantity: 1, unit: "gram" }],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("validates ingredients, duplicates, and conversions", async () => {
    const { user, workspace } = await createTenant(testDb);
    const item = await createItem(workspace.id, "Burger");
    const beef = await createIngredient(workspace.id, user.id, "Beef", 20);
    const other = await createTenant(testDb);
    const foreign = await createIngredient(
      other.workspace.id,
      other.user.id,
      "Foreign",
      1,
    );

    await expect(
      recipesService.createRecipe({
        workspaceId: workspace.id,
        userId: user.id,
        menuItemId: "00000000-0000-4000-8000-0000000000aa",
        yieldQty: 1,
        ingredients: [{ ingredientId: beef.id, quantity: 1, unit: "gram" }],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    await expect(
      recipesService.createRecipe({
        workspaceId: workspace.id,
        userId: user.id,
        menuItemId: item.id,
        yieldQty: 1,
        ingredients: [{ ingredientId: foreign.id, quantity: 1, unit: "gram" }],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    await expect(
      recipesService.createRecipe({
        workspaceId: workspace.id,
        userId: user.id,
        menuItemId: item.id,
        yieldQty: 1,
        ingredients: [
          { ingredientId: beef.id, quantity: 1, unit: "gram" },
          { ingredientId: beef.id, quantity: 2, unit: "gram" },
        ],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      recipesService.createRecipe({
        workspaceId: workspace.id,
        userId: user.id,
        menuItemId: item.id,
        yieldQty: 1,
        ingredients: [{ ingredientId: beef.id, quantity: 1, unit: "sack" }],
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("RecipesService.updateRecipe", () => {
  it("inserts the next version, cloning lines and yield when omitted", async () => {
    const { user, workspace } = await createTenant(testDb);
    const item = await createItem(workspace.id, "Burger");
    const beef = await createIngredient(workspace.id, user.id, "Beef", 20);
    const cheese = await createIngredient(workspace.id, user.id, "Cheese", 30);

    const first = await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      yieldQty: 1,
      ingredients: [{ ingredientId: beef.id, quantity: 100, unit: "gram" }],
    });

    // Price move between versions: the snapshot must follow the live cost
    // at each version's creation.
    await ingredientsService.updateIngredient({
      id: beef.id,
      workspaceId: workspace.id,
      userId: user.id,
      costPerBaseUnit: 25,
    });

    // Yield-only revision: lines clone from version 1.
    const revised = await recipesService.updateRecipe({
      id: first.recipe!.id,
      workspaceId: workspace.id,
      userId: user.id,
      yieldQty: 3,
    });

    expect(revised.recipe?.version).toBe(2);
    expect(revised.recipe?.yieldQty).toBe(3);
    expect(revised.recipe?.lines).toHaveLength(1);
    expect(revised.recipe?.lines[0]?.quantity).toBe(100);
    // Cloned lines snapshot the ingredient's CURRENT cost at revision time.
    expect(revised.recipe?.lines[0]?.costPerBaseUnit).toBe(25);

    // BOM-only revision: yield clones.
    const revisedAgain = await recipesService.updateRecipe({
      id: revised.recipe!.id,
      workspaceId: workspace.id,
      userId: user.id,
      ingredients: [
        { ingredientId: beef.id, quantity: 90, unit: "gram" },
        { ingredientId: cheese.id, quantity: 30, unit: "gram" },
      ],
    });

    expect(revisedAgain.recipe?.version).toBe(3);
    expect(revisedAgain.recipe?.yieldQty).toBe(3);
    expect(revisedAgain.recipe?.lines).toHaveLength(2);

    const { recipes: versions } = await recipesService.getRecipes({
      filters: { workspaceId: workspace.id, menuItemId: item.id },
    });
    expect(versions.map((row) => row.version)).toEqual([3, 2, 1]);
    expect(versions.filter((row) => row.isCurrent)).toHaveLength(1);

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    expect(events.filter((event) => event.type === "inventory.recipe.updated"))
      .toHaveLength(2);
  });
});

describe("RecipesService.getRecipeById", () => {
  it("reads history by version through the addressed row's scope", async () => {
    const { user, workspace } = await createTenant(testDb);
    const item = await createItem(workspace.id, "Burger");
    const beef = await createIngredient(workspace.id, user.id, "Beef", 20);

    const first = await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      yieldQty: 1,
      ingredients: [{ ingredientId: beef.id, quantity: 100, unit: "gram" }],
    });
    await ingredientsService.updateIngredient({
      id: beef.id,
      workspaceId: workspace.id,
      userId: user.id,
      costPerBaseUnit: 99,
    });
    const second = await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: item.id,
      yieldQty: 2,
      ingredients: [{ ingredientId: beef.id, quantity: 120, unit: "gram" }],
    });

    // History read keyed on the current version's id.
    const { recipe: history } = await recipesService.getRecipeById({
      id: second.recipe!.id,
      workspaceId: workspace.id,
      version: 1,
    });
    expect(history?.version).toBe(1);
    // The old version keeps the old cost snapshot — historical COGS stay
    // exact after prices move.
    expect(history?.lines[0]?.costPerBaseUnit).toBe(20);

    // The current read resolves the addressed row itself.
    const { recipe: current } = await recipesService.getRecipeById({
      id: second.recipe!.id,
      workspaceId: workspace.id,
    });
    expect(current?.version).toBe(2);
    expect(current?.lines[0]?.costPerBaseUnit).toBe(99);

    // Unknown version of the scope: null.
    const { recipe: missing } = await recipesService.getRecipeById({
      id: second.recipe!.id,
      workspaceId: workspace.id,
      version: 9,
    });
    expect(missing).toBeNull();

    // Another workspace's recipe is invisible.
    const other = await createTenant(testDb);
    const { recipe: foreign } = await recipesService.getRecipeById({
      id: first.recipe!.id,
      workspaceId: other.workspace.id,
    });
    expect(foreign).toBeNull();
  });
});

describe("RecipesService.getRecipes", () => {
  it("lists current versions workspace-wide and full history per item", async () => {
    const { user, workspace } = await createTenant(testDb);
    const burger = await createItem(workspace.id, "Burger");
    const hotdog = await createItem(workspace.id, "Hotdog");
    const beef = await createIngredient(workspace.id, user.id, "Beef", 20);

    await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: burger.id,
      yieldQty: 1,
      ingredients: [{ ingredientId: beef.id, quantity: 100, unit: "gram" }],
    });
    await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: burger.id,
      yieldQty: 1,
      ingredients: [{ ingredientId: beef.id, quantity: 110, unit: "gram" }],
    });
    await recipesService.createRecipe({
      workspaceId: workspace.id,
      userId: user.id,
      menuItemId: hotdog.id,
      yieldQty: 1,
      ingredients: [{ ingredientId: beef.id, quantity: 80, unit: "gram" }],
    });

    const { recipes: current } = await recipesService.getRecipes({
      filters: { workspaceId: workspace.id },
    });
    expect(current.map((row) => row.menuItemName).sort()).toEqual([
      "Burger",
      "Hotdog",
    ]);
    expect(current.every((row) => row.isCurrent)).toBe(true);

    const { recipes: burgerHistory } = await recipesService.getRecipes({
      filters: { workspaceId: workspace.id, menuItemId: burger.id },
    });
    expect(burgerHistory.map((row) => row.version)).toEqual([2, 1]);

    // Recipe line rows exist per version.
    const lines = await testDb
      .select()
      .from(recipeIngredients);
    const burgerLineCount = lines.filter((line) =>
      burgerHistory.some((row) => row.id === line.recipeId),
    );
    expect(burgerLineCount).toHaveLength(2);
  });
});
