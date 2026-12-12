import { z } from "@hono/zod-openapi";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  ingredients,
  selectIngredientSchema,
} from "../db/schemas/ingredients";
import {
  parLevels,
} from "../db/schemas/parLevels";
import {
  selectStockMovementSchema,
  stockMovements,
  stockMovementTypes,
} from "../db/schemas/stockMovements";
import { workspaces } from "../db/schemas/workspaces";
import { dispatchDomainEvent } from "../events/bus";
import { ConflictError } from "../utils/ConflictError";
import { InternalError } from "../utils/InternalError";
import { NotFoundError } from "../utils/NotFoundError";
import { convertQuantityToBase } from "./inventory/unitConversions";
import { EventLogger } from "./eventLoggerService";

const unitSchema = z.string().min(1).max(50);

const recordWasteSchema = z.object({
  ingredientId: z.uuid(),
  quantity: z.number().positive(),
  unit: unitSchema,
  reason: z.string().min(1).max(255),
});

type RecordWasteInput = z.infer<typeof recordWasteSchema>;

type RecordWasteProps = RecordWasteInput & {
  workspaceId: string;
  userId: string;
};

const recordWasteResponseSchema = z.object({
  movement: selectStockMovementSchema,
});

type RecordWasteResponse = z.infer<typeof recordWasteResponseSchema>;

const recordAdjustmentSchema = z.object({
  ingredientId: z.uuid(),
  // Signed: positive adds stock, negative removes it.
  quantity: z.number(),
  unit: unitSchema,
  reason: z.string().min(1).max(255),
});

type RecordAdjustmentInput = z.infer<typeof recordAdjustmentSchema>;

type RecordAdjustmentProps = RecordAdjustmentInput & {
  workspaceId: string;
  userId: string;
};

const recordAdjustmentResponseSchema = z.object({
  movement: selectStockMovementSchema,
});

type RecordAdjustmentResponse = z.infer<typeof recordAdjustmentResponseSchema>;

const getStockFiltersSchema = z.object({
  workspaceId: z.uuid(),
  // "true" keeps only ingredients whose on-hand is at or below their
  // reorder threshold (ingredients without a par row never match).
  belowPar: z.enum(["true", "false"]).optional(),
});

type GetStockFilters = z.infer<typeof getStockFiltersSchema>;

type GetStockProps = {
  filters: GetStockFilters;
};

const stockLevelSchema = selectIngredientSchema.extend({
  onHand: z.number(),
  parQuantity: z.number().nullable(),
  reorderThreshold: z.number().nullable(),
});

const getStockResponseSchema = z.object({
  stock: z.array(stockLevelSchema),
});

type GetStockResponse = z.infer<typeof getStockResponseSchema>;

type StockLevel = z.infer<typeof stockLevelSchema>;

type MovementType = (typeof stockMovementTypes)[number];

type RecordMovementProps = {
  workspaceId: string;
  ingredientId: string;
  type: MovementType;
  /**
   * The amount as the caller observed it, in `unit`. For receipt / waste /
   * depletion it is a positive magnitude (the service applies the type's
   * sign); for count / manual adjustments it is already signed.
   */
  quantity: number;
  unit: string;
  unitCost?: number | null;
  sourceType?: (typeof stockMovements.$inferSelect)["sourceType"];
  sourceId?: string | null;
  /** The acting user; null for system-driven flows (order depletion). */
  actorUserId: string | null;
  reason?: string | null;
};

/**
 * The single writer of the append-only stock ledger and the reader of its
 * on-hand projection. On-hand stock is never stored — it is the sum of
 * signed movement quantities, every one of them normalized to the
 * ingredient's base unit at write time through the workspace's explicit
 * unit conversions (a pair without a conversion row is a `ConflictError`,
 * never a silent assumption).
 *
 * `recordMovement` is the seam every other inventory flow (purchase
 * receives, count completions — and, in Phase 4, the order depletion
 * subscriber) goes through; it is transaction-scoped so callers can compose
 * it inside their own `db.transaction(...)` blocks. Movements are not
 * activity-logged (too chatty) — they are the event feed: each insert
 * writes an `inventory.movement.recorded` domain event on the same
 * transaction and dispatches it post-commit.
 */
class InventoryMovementsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Appends one movement to the ledger. The quantity is converted into the
   * ingredient's base unit (exact-direction conversions only), the type's
   * sign is applied for receipt / waste / depletion, and one
   * `inventory.movement.recorded` event row is written on the same
   * executor, dispatched post-commit by the caller-facing methods (this
   * method returns it instead, so composing services dispatch on their own
   * commit).
   *
   * Raises `NotFoundError` when the ingredient does not exist in the
   * workspace and `ConflictError` when no conversion row covers the unit
   * pair.
   */
  async recordMovement(
    props: RecordMovementProps,
  ): Promise<{
    movement: typeof stockMovements.$inferSelect;
    event: Awaited<ReturnType<EventLogger["record"]>>;
  }> {
    const [ingredient] = await this.db
      .select()
      .from(ingredients)
      .where(
        and(
          eq(ingredients.id, props.ingredientId),
          eq(ingredients.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    if (!ingredient) {
      throw new NotFoundError("ingredient not found in this workspace");
    }

    if (
      (props.type === "receipt" ||
        props.type === "waste" ||
        props.type === "depletion") &&
      props.quantity <= 0
    ) {
      throw new ConflictError(
        `${props.type} movements take a positive quantity; the sign is applied by the ledger`,
      );
    }

    const baseQuantity = await convertQuantityToBase(
      this.db,
      props.workspaceId,
      props.quantity,
      props.unit,
      ingredient.baseUnit,
    );

    const signedQuantity =
      props.type === "waste" || props.type === "depletion"
        ? -baseQuantity
        : baseQuantity;

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      throw new InternalError("workspace vanished before the movement insert");
    }

    const { movement, event } = await this.db.transaction(async (tx) => {
      const [movement] = await tx
        .insert(stockMovements)
        .values({
          workspaceId: props.workspaceId,
          ingredientId: props.ingredientId,
          type: props.type,
          quantity: signedQuantity,
          unit: ingredient.baseUnit,
          unitCost: props.unitCost ?? null,
          sourceType: props.sourceType ?? null,
          sourceId: props.sourceId ?? null,
          actorUserId: props.actorUserId ?? null,
          reason: props.reason ?? null,
        })
        .returning();

      if (!movement) {
        throw new InternalError("stock movement insert returned no row");
      }

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "inventory.movement.recorded",
        payload: {
          ingredientId: props.ingredientId,
          movementSeq: movement.seq,
        },
        actorUserId: props.actorUserId,
      });

      return { movement, event };
    });

    return { movement, event };
  }

  /**
   * Records waste: the positive magnitude depletes the ledger with a
   * `waste` movement carrying the reason.
   */
  async recordWaste(props: RecordWasteProps): Promise<RecordWasteResponse> {
    const { movement, event } = await this.recordMovement({
      workspaceId: props.workspaceId,
      ingredientId: props.ingredientId,
      type: "waste",
      quantity: props.quantity,
      unit: props.unit,
      actorUserId: props.userId,
      reason: props.reason,
    });

    dispatchDomainEvent(event);

    return { movement };
  }

  /**
   * Records a manual adjustment: a signed `manual_adjustment` movement with
   * a mandatory reason (the sensitive ledger correction path).
   */
  async recordAdjustment(
    props: RecordAdjustmentProps,
  ): Promise<RecordAdjustmentResponse> {
    const { movement, event } = await this.recordMovement({
      workspaceId: props.workspaceId,
      ingredientId: props.ingredientId,
      type: "manual_adjustment",
      quantity: props.quantity,
      unit: props.unit,
      actorUserId: props.userId,
      reason: props.reason,
    });

    dispatchDomainEvent(event);

    return { movement };
  }

  /**
   * The on-hand projection: every ingredient of the workspace with its
   * ledger balance (sum of signed movements, already in base units) and its
   * par row when one exists. With `belowPar` the result keeps only
   * ingredients whose balance is at or below their reorder threshold.
   * Archived ingredients are included — their stock is still real.
   */
  async getStockLevels(props: GetStockProps): Promise<GetStockResponse> {
    const onHand = sql`coalesce(sum(${stockMovements.quantity}), 0)`;

    const grouped = this.db
      .select({
        ingredient: ingredients,
        onHand,
        parQuantity: parLevels.parQuantity,
        reorderThreshold: parLevels.reorderThreshold,
      })
      .from(ingredients)
      .leftJoin(
        stockMovements,
        and(
          eq(stockMovements.workspaceId, props.filters.workspaceId),
          eq(stockMovements.ingredientId, ingredients.id),
        ),
      )
      .leftJoin(
        parLevels,
        and(
          eq(parLevels.workspaceId, props.filters.workspaceId),
          eq(parLevels.ingredientId, ingredients.id),
        ),
      )
      .where(eq(ingredients.workspaceId, props.filters.workspaceId))
      .groupBy(
        ingredients.id,
        parLevels.parQuantity,
        parLevels.reorderThreshold,
      );

    const filtered =
      props.filters.belowPar === "true"
        ? grouped.having(
            sql`${parLevels.reorderThreshold} is not null and coalesce(sum(${stockMovements.quantity}), 0) <= ${parLevels.reorderThreshold}`,
          )
        : grouped;

    const rows = await filtered.orderBy(
      asc(ingredients.name),
      asc(ingredients.createdAt),
    );

    const stock: StockLevel[] = rows.map((row) => ({
      ...row.ingredient,
      onHand: Number(row.onHand),
      parQuantity: row.parQuantity === null ? null : Number(row.parQuantity),
      reorderThreshold:
        row.reorderThreshold === null ? null : Number(row.reorderThreshold),
    }));

    return { stock };
  }

  /**
   * Resolves the organization a workspace belongs in, for event rows'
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
}

export type {
  RecordWasteInput,
  RecordWasteProps,
  RecordWasteResponse,
  RecordAdjustmentInput,
  RecordAdjustmentProps,
  RecordAdjustmentResponse,
  GetStockFilters,
  GetStockProps,
  GetStockResponse,
  StockLevel,
  RecordMovementProps,
  MovementType,
};
export {
  recordWasteSchema,
  recordWasteResponseSchema,
  recordAdjustmentSchema,
  recordAdjustmentResponseSchema,
  getStockFiltersSchema,
  getStockResponseSchema,
  InventoryMovementsService,
};
