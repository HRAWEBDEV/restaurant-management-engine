import { z } from "@hono/zod-openapi";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { ingredients } from "../db/schemas/ingredients";
import { itemVariants } from "../db/schemas/itemVariants";
import { menuItems } from "../db/schemas/menuItems";
import {
  recipeIngredients,
  selectRecipeIngredientSchema,
} from "../db/schemas/recipeIngredients";
import { recipes, selectRecipeSchema } from "../db/schemas/recipes";
import { workspaces } from "../db/schemas/workspaces";
import { recipeActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { dispatchDomainEvent } from "../events/bus";
import { InternalError } from "../utils/InternalError";
import { NotFoundError } from "../utils/NotFoundError";
import { resolveConversionFactor } from "./inventory/unitConversions";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const recipeLineInputSchema = z.object({
  ingredientId: z.uuid(),
  quantity: z.number().positive(),
  unit: z.string().min(1).max(50),
  // Prep loss, 0-100.
  wastePercent: z.number().int().min(0).max(100).optional(),
});

const createRecipeSchema = z.object({
  menuItemId: z.uuid(),
  // Null/omitted: the recipe applies to all variants of the item.
  variantId: z.uuid().nullable().optional(),
  // Portions one batch produces.
  yieldQty: z.number().positive(),
  ingredients: z.array(recipeLineInputSchema).min(1),
});

type CreateRecipeInput = z.infer<typeof createRecipeSchema>;

type CreateRecipeProps = CreateRecipeInput & {
  workspaceId: string;
  userId: string;
};

const recipeLineSchema = selectRecipeIngredientSchema.extend({
  ingredientName: z.string(),
});

const recipeDetailSchema = selectRecipeSchema.extend({
  menuItemName: z.string(),
  lines: z.array(recipeLineSchema),
});

const createRecipeResponseSchema = z.object({
  recipe: recipeDetailSchema.nullable(),
});

type CreateRecipeResponse = z.infer<typeof createRecipeResponseSchema>;

type RecipeDetail = z.infer<typeof recipeDetailSchema>;

const getRecipesFiltersSchema = z.object({
  workspaceId: z.uuid(),
  // With an item: every version of that item's recipe scopes (variantId
  // narrows to one scope). Without: the workspace's current versions only.
  menuItemId: z.uuid().optional(),
  variantId: z.uuid().optional(),
});

type GetRecipesFilters = z.infer<typeof getRecipesFiltersSchema>;

type GetRecipesProps = {
  filters: GetRecipesFilters;
};

const recipeSummarySchema = selectRecipeSchema.extend({
  menuItemName: z.string(),
});

const getRecipesResponseSchema = z.object({
  recipes: z.array(recipeSummarySchema),
});

type GetRecipesResponse = z.infer<typeof getRecipesResponseSchema>;

type GetRecipeByIdProps = {
  id: string;
  workspaceId: string;
  // Reads a specific version of the addressed recipe's scope instead of
  // the addressed row (history read).
  version?: number;
};

const getRecipeByIdResponseSchema = z.object({
  recipe: recipeDetailSchema.nullable(),
});

type GetRecipeByIdResponse = z.infer<typeof getRecipeByIdResponseSchema>;

const updateRecipeSchema = z.object({
  // Omitted fields clone the addressed version's values; ingredients, when
  // omitted, clone its lines.
  yieldQty: z.number().positive().optional(),
  variantId: z.uuid().nullable().optional(),
  ingredients: z.array(recipeLineInputSchema).optional(),
});

type UpdateRecipeInput = z.infer<typeof updateRecipeSchema>;

type UpdateRecipeProps = UpdateRecipeInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateRecipeResponseSchema = z.object({
  recipe: recipeDetailSchema.nullable(),
});

type UpdateRecipeResponse = z.infer<typeof updateRecipeResponseSchema>;

type RecipeLineInput = z.infer<typeof recipeLineInputSchema>;

/**
 * Data access service for recipes — the bills of materials behind menu
 * items (optionally scoped to one variant).
 *
 * Editing never mutates a version: create and update both insert the next
 * version row for the item/variant scope and flip `is_current`, so
 * historical orders (and Phase 8's COGS) keep resolving against the
 * version that was live when they happened. Every line snapshots the
 * ingredient's cost at version creation (integer minor units) and must
 * carry a unit the workspace can explicitly convert to the ingredient's
 * base unit. The workspace scope rides on the parent menu item; queries
 * join through it. Accepts either the shared db instance or a transaction
 * executor.
 */
class RecipesService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Lists recipe versions. Without a menuItemId: the workspace's current
   * versions only (every item/variant scope). With a menuItemId: every
   * version of that item's scopes, newest version first (variantId narrows
   * to one scope). Item names are joined in for the back-office listing.
   */
  async getRecipes(props: GetRecipesProps): Promise<GetRecipesResponse> {
    const scopeConditions = [
      eq(menuItems.workspaceId, props.filters.workspaceId),
    ];

    if (props.filters.menuItemId) {
      scopeConditions.push(eq(recipes.menuItemId, props.filters.menuItemId));
    } else {
      scopeConditions.push(eq(recipes.isCurrent, true));
    }

    if (props.filters.variantId) {
      scopeConditions.push(eq(recipes.variantId, props.filters.variantId));
    }

    const rows = await this.db
      .select({ recipe: recipes, menuItemName: menuItems.name })
      .from(recipes)
      .innerJoin(menuItems, eq(recipes.menuItemId, menuItems.id))
      .where(and(...scopeConditions))
      .orderBy(
        props.filters.menuItemId
          ? desc(recipes.version)
          : asc(menuItems.name),
        asc(recipes.variantId),
      );

    return {
      recipes: rows.map((row) => ({
        ...row.recipe,
        menuItemName: row.menuItemName,
      })),
    };
  }

  /**
   * Returns one recipe version with its lines (ingredient names joined
   * in), scoped through the parent item's workspace. With `version`, the
   * addressed row's scope is read at that version instead — the history
   * read; POS clients that only know the current version id can page
   * through an item's recipe history without discovering every row id.
   *
   * Returns null when the recipe (or the requested version of its scope)
   * does not exist in this workspace.
   */
  async getRecipeById(
    props: GetRecipeByIdProps,
  ): Promise<GetRecipeByIdResponse> {
    const scoped = await this.getScopedRecipe(props.id, props.workspaceId);

    if (!scoped) {
      return { recipe: null };
    }

    let recipe = scoped.recipe;

    if (props.version !== undefined && props.version !== scoped.recipe.version) {
      const versionConditions = [
        eq(recipes.menuItemId, scoped.recipe.menuItemId),
        eq(recipes.version, props.version),
      ];

      if (scoped.recipe.variantId) {
        versionConditions.push(eq(recipes.variantId, scoped.recipe.variantId));
      } else {
        versionConditions.push(isNull(recipes.variantId));
      }

      const [versionRow] = await this.db
        .select()
        .from(recipes)
        .where(and(...versionConditions))
        .limit(1);

      if (!versionRow) {
        return { recipe: null };
      }

      recipe = versionRow;
    }

    const lines = await this.db
      .select({
        line: recipeIngredients,
        ingredientName: ingredients.name,
      })
      .from(recipeIngredients)
      .innerJoin(
        ingredients,
        eq(recipeIngredients.ingredientId, ingredients.id),
      )
      .where(eq(recipeIngredients.recipeId, recipe.id))
      .orderBy(asc(recipeIngredients.createdAt));

    return {
      recipe: {
        ...recipe,
        menuItemName: scoped.menuItemName,
        lines: lines.map((row) => ({
          ...row.line,
          ingredientName: row.ingredientName,
        })),
      },
    };
  }

  /**
   * Creates the next recipe version for the item/variant scope: version
   * = max + 1, `is_current` flips from the previous current row, and the
   * lines snapshot each ingredient's cost at creation (integer minor
   * units). The item, optional variant, and every ingredient must belong
   * to the workspace; each line's unit must have an explicit conversion to
   * the ingredient's base unit; an ingredient may appear on at most one
   * line. A `recipe.created` activity row and an
   * `inventory.recipe.created` event are written on the same transaction.
   *
   * Returns null when the workspace does not exist; raises NotFoundError
   * for a foreign item/variant/ingredient and ConflictError for a
   * duplicate line ingredient or a missing unit conversion.
   */
  async createRecipe(
    props: CreateRecipeProps,
  ): Promise<CreateRecipeResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { recipe: null };
    }

    const scoped = await this.getScopedItem(
      props.menuItemId,
      props.workspaceId,
    );

    if (!scoped) {
      throw new NotFoundError("menu item not found in this workspace");
    }

    if (props.variantId) {
      const [variant] = await this.db
        .select({ id: itemVariants.id })
        .from(itemVariants)
        .where(
          and(
            eq(itemVariants.id, props.variantId),
            eq(itemVariants.menuItemId, props.menuItemId),
          ),
        )
        .limit(1);

      if (!variant) {
        throw new NotFoundError(
          "variant not found for this menu item in this workspace",
        );
      }
    }

    const ingredientRows = await this.validateLines(
      props.workspaceId,
      props.ingredients,
    );

    const actorLabel = await this.getActorLabel(props.userId);
    const version = (await this.getCurrentVersion(
      props.menuItemId,
      props.variantId ?? null,
    )) + 1;

    const { recipe, event } = await this.db.transaction(async (tx) => {
      await this.flipCurrent(tx, props.menuItemId, props.variantId ?? null);

      const [recipe] = await tx
        .insert(recipes)
        .values({
          menuItemId: props.menuItemId,
          variantId: props.variantId ?? null,
          version,
          yieldQty: props.yieldQty,
          isCurrent: true,
        })
        .returning();

      if (!recipe) {
        throw new InternalError("recipe insert returned no row");
      }

      await tx.insert(recipeIngredients).values(
        props.ingredients.map((line) => {
          const ingredient = ingredientRows.get(line.ingredientId);

          if (!ingredient) {
            throw new InternalError("validated recipe ingredient is missing");
          }

          return {
            recipeId: recipe.id,
            ingredientId: line.ingredientId,
            quantity: line.quantity,
            unit: line.unit,
            wastePercent: line.wastePercent ?? 0,
            costPerBaseUnit: ingredient.costPerBaseUnit,
          };
        }),
      );

      await new ActivityLogger(tx).recordChange(recipeActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "created",
        entityId: recipe.id,
        after: recipe,
        summary: `${actorLabel} created recipe version ${version} for menu item "${scoped.name}" (${props.ingredients.length} ingredients)`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "inventory.recipe.created",
        payload: { recipeId: recipe.id },
        actorUserId: props.userId,
      });

      return { recipe, event };
    });

    dispatchDomainEvent(event);

    return {
      recipe: await this.attachLines(recipe, scoped.name),
    };
  }

  /**
   * Revises a recipe: inserts the next version of the addressed row's
   * scope. Omitted fields clone the addressed version — `ingredients`
   * omitted clones its lines, `yieldQty` omitted keeps it — so a revision
   * can change just the BOM or just the yield. The item, variant, and
   * ingredient validations match create. A `recipe.updated` activity row
   * and an `inventory.recipe.updated` event (keyed on the new version row)
   * are written on the same transaction.
   *
   * Returns null when the recipe does not exist in this workspace;
   * NotFoundError/ConflictError semantics match create.
   */
  async updateRecipe(
    props: UpdateRecipeProps,
  ): Promise<UpdateRecipeResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { recipe: null };
    }

    const scoped = await this.getScopedRecipe(props.id, props.workspaceId);

    if (!scoped) {
      return { recipe: null };
    }

    const existingLines = await this.db
      .select()
      .from(recipeIngredients)
      .where(eq(recipeIngredients.recipeId, props.id))
      .orderBy(asc(recipeIngredients.createdAt));

    const nextLines: RecipeLineInput[] =
      props.ingredients ??
      existingLines.map((line) => ({
        ingredientId: line.ingredientId,
        quantity: line.quantity,
        unit: line.unit,
        wastePercent: line.wastePercent,
      }));

    const ingredientRows = await this.validateLines(
      props.workspaceId,
      nextLines,
    );

    const actorLabel = await this.getActorLabel(props.userId);
    const version =
      (await this.getCurrentVersion(
        scoped.recipe.menuItemId,
        scoped.recipe.variantId,
      )) + 1;

    const { recipe, event } = await this.db.transaction(async (tx) => {
      await this.flipCurrent(
        tx,
        scoped.recipe.menuItemId,
        scoped.recipe.variantId,
      );

      const [recipe] = await tx
        .insert(recipes)
        .values({
          menuItemId: scoped.recipe.menuItemId,
          variantId: scoped.recipe.variantId,
          version,
          yieldQty: props.yieldQty ?? scoped.recipe.yieldQty,
          isCurrent: true,
        })
        .returning();

      if (!recipe) {
        throw new InternalError("recipe version insert returned no row");
      }

      await tx.insert(recipeIngredients).values(
        nextLines.map((line) => {
          const ingredient = ingredientRows.get(line.ingredientId);

          if (!ingredient) {
            throw new InternalError("validated recipe ingredient is missing");
          }

          return {
            recipeId: recipe.id,
            ingredientId: line.ingredientId,
            quantity: line.quantity,
            unit: line.unit,
            wastePercent: line.wastePercent ?? 0,
            costPerBaseUnit: ingredient.costPerBaseUnit,
          };
        }),
      );

      await new ActivityLogger(tx).recordChange(recipeActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "updated",
        entityId: recipe.id,
        before: scoped.recipe,
        after: recipe,
        summary: `${actorLabel} revised the recipe for menu item "${scoped.menuItemName}" to version ${version} (${nextLines.length} ingredients)`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "inventory.recipe.updated",
        payload: { recipeId: recipe.id },
        actorUserId: props.userId,
      });

      return { recipe, event };
    });

    dispatchDomainEvent(event);

    return {
      recipe: await this.attachLines(recipe, scoped.menuItemName),
    };
  }

  /**
   * Validates the BOM lines for a version insert: ingredients must belong
   * to the workspace, appear at most once, and carry units the workspace
   * can explicitly convert to the ingredient's base unit. Returns the
   * ingredient rows (with the cost snapshots the insert reads).
   */
  private async validateLines(workspaceId: string, lines: RecipeLineInput[]) {
    const ingredientIds = lines.map((line) => line.ingredientId);

    if (new Set(ingredientIds).size !== ingredientIds.length) {
      throw new ConflictError(
        "each ingredient may appear on at most one line of a recipe",
      );
    }

    const rows = await this.db
      .select()
      .from(ingredients)
      .where(
        and(
          eq(ingredients.workspaceId, workspaceId),
          inArray(ingredients.id, ingredientIds),
        ),
      );
    const byId = new Map(rows.map((row) => [row.id, row] as const));

    for (const line of lines) {
      const ingredient = byId.get(line.ingredientId);

      if (!ingredient) {
        throw new NotFoundError("ingredient not found in this workspace");
      }

      const factor = await resolveConversionFactor(
        this.db,
        workspaceId,
        line.unit,
        ingredient.baseUnit,
      );

      if (factor === null) {
        throw new ConflictError(
          `no unit conversion from "${line.unit}" to "${ingredient.baseUnit}" is declared in this workspace`,
        );
      }
    }

    return byId;
  }

  /**
   * The highest version number of an item/variant scope (0 when the scope
   * has no versions yet).
   */
  private async getCurrentVersion(menuItemId: string, variantId: string | null) {
    const conditions = [eq(recipes.menuItemId, menuItemId)];

    if (variantId) {
      conditions.push(eq(recipes.variantId, variantId));
    } else {
      conditions.push(isNull(recipes.variantId));
    }

    const [row] = await this.db
      .select({ maxVersion: sql<number>`coalesce(max(${recipes.version}), 0)` })
      .from(recipes)
      .where(and(...conditions));

    return Number(row?.maxVersion ?? 0);
  }

  /**
   * Flips the scope's current versions off — the insert that follows
   * becomes the only current one.
   */
  private async flipCurrent(
    tx: DBExecutor,
    menuItemId: string,
    variantId: string | null,
  ) {
    const conditions = [
      eq(recipes.menuItemId, menuItemId),
      eq(recipes.isCurrent, true),
    ];

    if (variantId) {
      conditions.push(eq(recipes.variantId, variantId));
    } else {
      conditions.push(isNull(recipes.variantId));
    }

    await tx
      .update(recipes)
      .set({ isCurrent: false })
      .where(and(...conditions));
  }

  /**
   * A recipe row joined with its parent item's name, scoped through the
   * item's workspace. Returns null when the recipe does not exist in this
   * workspace.
   */
  private async getScopedRecipe(id: string, workspaceId: string) {
    const [row] = await this.db
      .select({ recipe: recipes, menuItemName: menuItems.name })
      .from(recipes)
      .innerJoin(menuItems, eq(recipes.menuItemId, menuItems.id))
      .where(and(eq(recipes.id, id), eq(menuItems.workspaceId, workspaceId)))
      .limit(1);

    return row ?? null;
  }

  /**
   * A menu item scoped to the workspace, or null when the item does not
   * exist in it.
   */
  private async getScopedItem(menuItemId: string, workspaceId: string) {
    const [item] = await this.db
      .select({ id: menuItems.id, name: menuItems.name })
      .from(menuItems)
      .where(
        and(
          eq(menuItems.id, menuItemId),
          eq(menuItems.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    return item ?? null;
  }

  /**
   * Loads the detail read's lines for a recipe row.
   */
  private async attachLines(
    recipe: typeof recipes.$inferSelect,
    menuItemName: string,
  ): Promise<RecipeDetail> {
    const lines = await this.db
      .select({
        line: recipeIngredients,
        ingredientName: ingredients.name,
      })
      .from(recipeIngredients)
      .innerJoin(
        ingredients,
        eq(recipeIngredients.ingredientId, ingredients.id),
      )
      .where(eq(recipeIngredients.recipeId, recipe.id))
      .orderBy(asc(recipeIngredients.createdAt));

    return {
      ...recipe,
      menuItemName,
      lines: lines.map((row) => ({
        ...row.line,
        ingredientName: row.ingredientName,
      })),
    };
  }

  /**
   * Resolves the organization a workspace belongs to, for the audit rows'
   * tenant scope. Returns null when the workspace does not exist.
   */
  private async getWorkspaceOrganizationId(workspaceId: string) {
    const [workspace] = await this.db
      .select({ organizationId: workspaces.organizationId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    return workspace?.organizationId ?? null;
  }

  /**
   * Snapshot label for the audit row; survives later user renames/deletes.
   */
  private async getActorLabel(userId: string) {
    const { user: actor } = await new UsersService(this.db).getUserById({
      id: userId,
    });

    return actor?.name ?? "unknown user";
  }
}

export type {
  CreateRecipeInput,
  CreateRecipeProps,
  CreateRecipeResponse,
  GetRecipesFilters,
  GetRecipesProps,
  GetRecipesResponse,
  GetRecipeByIdProps,
  GetRecipeByIdResponse,
  UpdateRecipeInput,
  UpdateRecipeProps,
  UpdateRecipeResponse,
  RecipeDetail,
};
export {
  createRecipeSchema,
  createRecipeResponseSchema,
  getRecipesFiltersSchema,
  getRecipesResponseSchema,
  getRecipeByIdResponseSchema,
  updateRecipeSchema,
  updateRecipeResponseSchema,
  RecipesService,
};
