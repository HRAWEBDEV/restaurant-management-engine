import { z } from "@hono/zod-openapi";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  ingredientBaseUnits,
  ingredients,
  selectIngredientSchema,
} from "../db/schemas/ingredients";
import {
  parLevels,
  selectParLevelSchema,
} from "../db/schemas/parLevels";
import { suppliers } from "../db/schemas/suppliers";
import { stockMovements } from "../db/schemas/stockMovements";
import { workspaces } from "../db/schemas/workspaces";
import {
  ingredientActivity,
  parLevelActivity,
} from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import {
  isForeignKeyViolation,
  isUniqueViolation,
} from "../utils/dbErrors";
import { dispatchDomainEvent } from "../events/bus";
import { InternalError } from "../utils/InternalError";
import { NotFoundError } from "../utils/NotFoundError";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const createIngredientSchema = z.object({
  name: z.string().min(1).max(100),
  baseUnit: z.enum(ingredientBaseUnits),
  costPerBaseUnit: z.number().int().min(0).default(0),
  supplierId: z.uuid().nullable().optional(),
});

type CreateIngredientInput = z.infer<typeof createIngredientSchema>;

type CreateIngredientProps = CreateIngredientInput & {
  workspaceId: string;
  userId: string;
};

const createIngredientResponseSchema = z.object({
  ingredient: selectIngredientSchema.nullable(),
});

type CreateIngredientResponse = z.infer<typeof createIngredientResponseSchema>;

const updateIngredientSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  baseUnit: z.enum(ingredientBaseUnits).optional(),
  costPerBaseUnit: z.number().int().min(0).optional(),
  supplierId: z.uuid().nullable().optional(),
  isActive: z.boolean().optional(),
});

type UpdateIngredientInput = z.infer<typeof updateIngredientSchema>;

type UpdateIngredientProps = UpdateIngredientInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateIngredientResponseSchema = z.object({
  ingredient: selectIngredientSchema.nullable(),
});

type UpdateIngredientResponse = z.infer<typeof updateIngredientResponseSchema>;

const getIngredientsFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetIngredientsFilters = z.infer<typeof getIngredientsFiltersSchema>;

type GetIngredientsProps = {
  filters: GetIngredientsFilters;
};

const getIngredientsResponseSchema = z.object({
  ingredients: z.array(selectIngredientSchema),
});

type GetIngredientsResponse = z.infer<typeof getIngredientsResponseSchema>;

type GetIngredientByIdProps = {
  id: string;
  workspaceId: string;
};

const getIngredientByIdResponseSchema = z.object({
  ingredient: selectIngredientSchema.nullable(),
});

type GetIngredientByIdResponse = z.infer<
  typeof getIngredientByIdResponseSchema
>;

const replaceParLevelsSchema = z.object({
  levels: z
    .array(
      z.object({
        ingredientId: z.uuid(),
        parQuantity: z.number().min(0),
        reorderThreshold: z.number().min(0),
      }),
    )
    .min(1),
});

type ReplaceParLevelsInput = z.infer<typeof replaceParLevelsSchema>;

type ReplaceParLevelsProps = ReplaceParLevelsInput & {
  workspaceId: string;
  userId: string;
};

const getParLevelsResponseSchema = z.object({
  levels: z.array(
    selectParLevelSchema.extend({
      ingredientName: z.string().nullable(),
    }),
  ),
});

type GetParLevelsResponse = z.infer<typeof getParLevelsResponseSchema>;

const replaceParLevelsResponseSchema = z.object({
  levels: z.array(selectParLevelSchema),
});

type ReplaceParLevelsResponse = z.infer<typeof replaceParLevelsResponseSchema>;

/**
 * Data access service for ingredients — the stockable things the kitchen
 * consumes — plus their par levels (the reorder config of the below-par
 * report).
 *
 * Every query is scoped by `workspaceId`; permissions are enforced by the
 * route layer. Deletion follows the ledger rule: an ingredient referenced by
 * any stock movement archives (`is_active = false`), and so does one a
 * recipe/purchase/count line still points at (the restrict FKs refuse the
 * delete); only an unreferenced ingredient is hard-deleted. Changing the
 * base unit reinterprets the whole ledger, so it is refused while any
 * movement exists. Accepts either the shared db instance or a transaction
 * executor, so the same service can be reused inside `db.transaction(...)`
 * blocks.
 */
class IngredientsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every ingredient of the workspace, name first — archived ones
   * included (this is the back-office read; the below-par report and the
   * stock projection carry their own filtering).
   */
  async getIngredients(
    props: GetIngredientsProps,
  ): Promise<GetIngredientsResponse> {
    const rows = await this.db
      .select()
      .from(ingredients)
      .where(eq(ingredients.workspaceId, props.filters.workspaceId))
      .orderBy(asc(ingredients.name), asc(ingredients.createdAt));

    return { ingredients: rows };
  }

  /**
   * Returns a single ingredient scoped to the workspace, or null when the
   * id is unknown or belongs to another workspace.
   */
  async getIngredientById(
    props: GetIngredientByIdProps,
  ): Promise<GetIngredientByIdResponse> {
    const [ingredient] = await this.db
      .select()
      .from(ingredients)
      .where(
        and(
          eq(ingredients.id, props.id),
          eq(ingredients.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return { ingredient: ingredient ?? null };
  }

  /**
   * Creates an ingredient in the workspace. A name already used in the
   * workspace raises `ConflictError`; an unknown `supplierId` is reported as
   * not found. An `ingredient.created` activity row and an
   * `inventory.ingredient.created` event are written on the same
   * transaction.
   *
   * Returns null when the workspace does not exist.
   */
  async createIngredient(
    props: CreateIngredientProps,
  ): Promise<CreateIngredientResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { ingredient: null };
    }

    if (props.supplierId) {
      await this.assertSupplierInWorkspace(props.supplierId, props.workspaceId);
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { ingredient, event } = await this.db.transaction(async (tx) => {
        const [ingredient] = await tx
          .insert(ingredients)
          .values({
            workspaceId: props.workspaceId,
            name: props.name,
            baseUnit: props.baseUnit,
            costPerBaseUnit: props.costPerBaseUnit,
            supplierId: props.supplierId ?? null,
          })
          .returning();

        if (!ingredient) {
          throw new InternalError("ingredient insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(ingredientActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: ingredient.id,
          after: ingredient,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "inventory.ingredient.created",
          payload: { ingredientId: ingredient.id },
          actorUserId: props.userId,
        });

        return { ingredient, event };
      });

      dispatchDomainEvent(event);

      return { ingredient };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "ingredient name already exists in this workspace",
        );
      }

      throw error;
    }
  }

  /**
   * Updates an ingredient's name, base unit, cost, supplier, and/or active
   * flag scoped to the workspace. A no-change request returns the current
   * row without writing an audit row. Changing the base unit reinterprets
   * the ledger, so it raises `ConflictError` while any movement exists. A
   * name already used by another ingredient raises `ConflictError`; an
   * unknown supplier is reported as not found. An
   * `ingredient.updated` activity row with the field-level diff and an
   * `inventory.ingredient.updated` event are written on the same
   * transaction.
   *
   * Returns null when the ingredient does not exist in this workspace.
   */
  async updateIngredient(
    props: UpdateIngredientProps,
  ): Promise<UpdateIngredientResponse> {
    const { ingredient: existing } = await this.getIngredientById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { ingredient: null };
    }

    if (
      props.baseUnit !== undefined &&
      props.baseUnit !== existing.baseUnit
    ) {
      const referenced = await this.hasMovements(props.id, props.workspaceId);

      if (referenced) {
        throw new ConflictError(
          "the base unit cannot change while stock movements exist — the ledger is recorded in the old unit",
        );
      }
    }

    const values: Partial<typeof ingredients.$inferInsert> = {};

    if (props.name !== undefined && props.name !== existing.name) {
      values.name = props.name;
    }

    if (props.baseUnit !== undefined && props.baseUnit !== existing.baseUnit) {
      values.baseUnit = props.baseUnit;
    }

    if (
      props.costPerBaseUnit !== undefined &&
      props.costPerBaseUnit !== existing.costPerBaseUnit
    ) {
      values.costPerBaseUnit = props.costPerBaseUnit;
    }

    if (
      props.supplierId !== undefined &&
      props.supplierId !== existing.supplierId
    ) {
      values.supplierId = props.supplierId ?? null;
    }

    if (props.isActive !== undefined && props.isActive !== existing.isActive) {
      values.isActive = props.isActive;
    }

    if (Object.keys(values).length === 0) {
      return { ingredient: existing };
    }

    if (values.supplierId) {
      await this.assertSupplierInWorkspace(
        values.supplierId,
        props.workspaceId,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { ingredient: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { ingredient, event } = await this.db.transaction(async (tx) => {
        const [ingredient] = await tx
          .update(ingredients)
          .set(values)
          .where(
            and(
              eq(ingredients.id, props.id),
              eq(ingredients.workspaceId, props.workspaceId),
            ),
          )
          .returning();

        if (!ingredient) {
          throw new InternalError("ingredient update returned no row");
        }

        await new ActivityLogger(tx).recordChange(ingredientActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: ingredient.id,
          before: existing,
          after: ingredient,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "inventory.ingredient.updated",
          payload: { ingredientId: ingredient.id },
          actorUserId: props.userId,
        });

        return { ingredient, event };
      });

      dispatchDomainEvent(event);

      return { ingredient };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "ingredient name already exists in this workspace",
        );
      }

      throw error;
    }
  }

  /**
   * Deletes an ingredient when nothing references it, archives it when
   * something does: ledger movements first (the documented rule), then any
   * recipe/purchase/count line still pointing at the row (the restrict FKs
   * refuse the delete and the service falls back to the archive). Archiving
   * an already archived ingredient returns the current row without writing
   * an audit row. An `ingredient.archived` or `ingredient.deleted` activity
   * row and the matching event are written on the same transaction.
   *
   * Returns null when the ingredient does not exist in this workspace.
   */
  async deleteIngredient(
    props: GetIngredientByIdProps & { userId: string },
  ): Promise<UpdateIngredientResponse> {
    const { ingredient: existing } = await this.getIngredientById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { ingredient: null };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { ingredient: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    if (!existing.isActive) {
      return { ingredient: existing };
    }

    const referenced = await this.hasMovements(props.id, props.workspaceId);

    if (referenced) {
      return this.archiveIngredient(existing, organizationId, props, actorLabel);
    }

    try {
      const { ingredient, event } = await this.db.transaction(async (tx) => {
        const [ingredient] = await tx
          .delete(ingredients)
          .where(
            and(
              eq(ingredients.id, props.id),
              eq(ingredients.workspaceId, props.workspaceId),
            ),
          )
          .returning();

        if (!ingredient) {
          throw new InternalError("ingredient delete returned no row");
        }

        await new ActivityLogger(tx).recordChange(ingredientActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "deleted",
          entityId: ingredient.id,
          before: existing,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "inventory.ingredient.deleted",
          payload: { ingredientId: ingredient.id },
          actorUserId: props.userId,
        });

        return { ingredient, event };
      });

      dispatchDomainEvent(event);

      return { ingredient };
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        // A recipe/purchase/count line still points at the row: archive
        // instead of deleting, on the same terms as a movement reference.
        return this.archiveIngredient(
          existing,
          organizationId,
          props,
          actorLabel,
        );
      }

      throw error;
    }
  }

  /**
   * Returns the workspace's par levels with the ingredient names, ingredient
   * first.
   */
  async getParLevels(props: GetIngredientsProps): Promise<GetParLevelsResponse> {
    const rows = await this.db
      .select({
        level: parLevels,
        ingredientName: ingredients.name,
      })
      .from(parLevels)
      .innerJoin(ingredients, eq(parLevels.ingredientId, ingredients.id))
      .where(eq(parLevels.workspaceId, props.filters.workspaceId))
      .orderBy(asc(ingredients.name));

    return {
      levels: rows.map((row) => ({
        ...row.level,
        ingredientName: row.ingredientName,
      })),
    };
  }

  /**
   * Replaces the workspace's par configuration from a full list: rows in the
   * list are upserted (inserted or updated), rows for ingredients absent
   * from it are deleted — a PUT carries the whole state. Every ingredient in
   * the list must exist in the workspace. One `par_level` activity row per
   * created/updated/deleted level is written on the same transaction,
   * anchored on the ingredient id (the stable key across upserts).
   *
   * Returns null when the workspace does not exist.
   */
  async replaceParLevels(
    props: ReplaceParLevelsProps,
  ): Promise<ReplaceParLevelsResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { levels: [] };
    }

    const ingredientIds = [
      ...new Set(props.levels.map((level) => level.ingredientId)),
    ];
    const knownIngredients = await this.db
      .select({ id: ingredients.id, name: ingredients.name })
      .from(ingredients)
      .where(
        and(
          eq(ingredients.workspaceId, props.workspaceId),
          inArray(ingredients.id, ingredientIds),
        ),
      );
    const knownIds = new Set(knownIngredients.map((row) => row.id));
    const namesById = new Map(
      knownIngredients.map((row) => [row.id, row.name] as const),
    );

    for (const level of props.levels) {
      if (!knownIds.has(level.ingredientId)) {
        throw new NotFoundError("ingredient not found in this workspace");
      }
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { levels } = await this.db.transaction(async (tx) => {
      const existingRows = await tx
        .select()
        .from(parLevels)
        .where(eq(parLevels.workspaceId, props.workspaceId));
      const existingByIngredient = new Map(
        existingRows.map((row) => [row.ingredientId, row]),
      );

      const levels: Array<typeof parLevels.$inferSelect> = [];

      for (const level of props.levels) {
        const existingRow = existingByIngredient.get(level.ingredientId);
        const unchanged =
          existingRow !== undefined &&
          existingRow.parQuantity === level.parQuantity &&
          existingRow.reorderThreshold === level.reorderThreshold;

        if (unchanged) {
          levels.push(existingRow);
          continue;
        }

        const [upserted] = await tx
          .insert(parLevels)
          .values({
            workspaceId: props.workspaceId,
            ingredientId: level.ingredientId,
            parQuantity: level.parQuantity,
            reorderThreshold: level.reorderThreshold,
          })
          .onConflictDoUpdate({
            target: [parLevels.workspaceId, parLevels.ingredientId],
            set: {
              parQuantity: level.parQuantity,
              reorderThreshold: level.reorderThreshold,
            },
          })
          .returning();

        if (!upserted) {
          throw new InternalError("par level upsert returned no row");
        }

        const ingredientName = namesById.get(level.ingredientId) ?? "";

        await new ActivityLogger(tx).recordChange(parLevelActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: existingRow ? "updated" : "created",
          entityId: level.ingredientId,
          before: existingRow,
          after: upserted,
          summary: `${actorLabel} ${existingRow ? "updated" : "set"} par level for ingredient "${ingredientName}"`,
        });

        levels.push(upserted);
      }

      const removed = existingRows.filter(
        (row) => !ingredientIds.includes(row.ingredientId),
      );

      for (const row of removed) {
        const [deletedRow] = await tx
          .delete(parLevels)
          .where(eq(parLevels.id, row.id))
          .returning();

        if (!deletedRow) {
          throw new InternalError("par level delete returned no row");
        }

        const ingredientName = namesById.get(row.ingredientId) ?? "";

        await new ActivityLogger(tx).recordChange(parLevelActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "deleted",
          entityId: row.ingredientId,
          before: row,
          summary: `${actorLabel} removed par level for ingredient "${ingredientName}"`,
        });
      }

      return { levels };
    });

    return { levels };
  }

  /**
   * Archives the ingredient row (the referenced-delete fallback) with its
   * audit row and event, on one transaction.
   */
  private async archiveIngredient(
    existing: typeof ingredients.$inferSelect,
    organizationId: string,
    props: GetIngredientByIdProps & { userId: string },
    actorLabel: string,
  ): Promise<UpdateIngredientResponse> {
    const { ingredient, event } = await this.db.transaction(async (tx) => {
      const [ingredient] = await tx
        .update(ingredients)
        .set({ isActive: false })
        .where(
          and(
            eq(ingredients.id, props.id),
            eq(ingredients.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!ingredient) {
        throw new InternalError("ingredient archive returned no row");
      }

      await new ActivityLogger(tx).recordChange(ingredientActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "archived",
        entityId: ingredient.id,
        before: existing,
        after: ingredient,
        summary: `${actorLabel} archived ingredient "${existing.name}" (referenced by inventory records)`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "inventory.ingredient.archived",
        payload: { ingredientId: ingredient.id },
        actorUserId: props.userId,
      });

      return { ingredient, event };
    });

    dispatchDomainEvent(event);

    return { ingredient };
  }

  /**
   * Whether any stock movement references the ingredient in the workspace.
   */
  private async hasMovements(ingredientId: string, workspaceId: string) {
    const [row] = await this.db
      .select({ seq: stockMovements.seq })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.ingredientId, ingredientId),
          eq(stockMovements.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    return row !== undefined;
  }

  /**
   * A supplier id from a request body must address a supplier of the same
   * workspace; a foreign one is indistinguishable from a missing one and
   * reported as not found.
   */
  private async assertSupplierInWorkspace(
    supplierId: string,
    workspaceId: string,
  ) {
    const [supplier] = await this.db
      .select({ id: suppliers.id })
      .from(suppliers)
      .where(
        and(eq(suppliers.id, supplierId), eq(suppliers.workspaceId, workspaceId)),
      )
      .limit(1);

    if (!supplier) {
      throw new NotFoundError("supplier not found in this workspace");
    }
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
  CreateIngredientInput,
  CreateIngredientProps,
  CreateIngredientResponse,
  UpdateIngredientInput,
  UpdateIngredientProps,
  UpdateIngredientResponse,
  GetIngredientsFilters,
  GetIngredientsProps,
  GetIngredientsResponse,
  GetIngredientByIdProps,
  GetIngredientByIdResponse,
  ReplaceParLevelsInput,
  ReplaceParLevelsProps,
  ReplaceParLevelsResponse,
  GetParLevelsResponse,
};
export {
  createIngredientSchema,
  createIngredientResponseSchema,
  updateIngredientSchema,
  updateIngredientResponseSchema,
  getIngredientsFiltersSchema,
  getIngredientsResponseSchema,
  getIngredientByIdResponseSchema,
  replaceParLevelsSchema,
  getParLevelsResponseSchema,
  replaceParLevelsResponseSchema,
  IngredientsService,
};
