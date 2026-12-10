import { z } from "@hono/zod-openapi";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { ingredients } from "../db/schemas/ingredients";
import {
  selectStockCountSchema,
  stockCounts,
} from "../db/schemas/stockCounts";
import { stockCountLines } from "../db/schemas/stockCountLines";
import { stockMovements } from "../db/schemas/stockMovements";
import { workspaces } from "../db/schemas/workspaces";
import { stockCountActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { dispatchDomainEvent } from "../events/bus";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { NotFoundError } from "../utils/NotFoundError";
import { convertQuantityToBase } from "./inventory/unitConversions";
import { InventoryMovementsService } from "./inventoryMovementsService";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const countLineInputSchema = z.object({
  ingredientId: z.uuid(),
  // The physically observed quantity, in the unit it was counted in.
  quantity: z.number().min(0),
  unit: z.string().min(1).max(50),
});

const completeStockCountSchema = z.object({
  lines: z.array(countLineInputSchema).min(1),
});

type CompleteStockCountInput = z.infer<typeof completeStockCountSchema>;

type CompleteStockCountProps = CompleteStockCountInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const completedLineSchema = z.object({
  ingredientId: z.string(),
  ingredientName: z.string(),
  countedQuantity: z.number(),
  unit: z.string(),
  // The ledger balance at completion time, in the ingredient's base unit.
  theoretical: z.number(),
  // counted (base) - theoretical (base); the adjustment movement's quantity.
  variance: z.number(),
});

const completedCountSchema = selectStockCountSchema.extend({
  lines: z.array(completedLineSchema),
});

const completeStockCountResponseSchema = z.object({
  count: completedCountSchema.nullable(),
});

type CompleteStockCountResponse = z.infer<
  typeof completeStockCountResponseSchema
>;

const getStockCountsFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetStockCountsFilters = z.infer<typeof getStockCountsFiltersSchema>;

type GetStockCountsProps = {
  filters: GetStockCountsFilters;
};

const getStockCountsResponseSchema = z.object({
  counts: z.array(selectStockCountSchema),
});

type GetStockCountsResponse = z.infer<typeof getStockCountsResponseSchema>;

type CreateStockCountProps = {
  workspaceId: string;
  userId: string;
};

const createStockCountResponseSchema = z.object({
  count: selectStockCountSchema.nullable(),
});

type CreateStockCountResponse = z.infer<typeof createStockCountResponseSchema>;

type CountLineInput = z.infer<typeof countLineInputSchema>;

/**
 * Data access service for stock counts — the physical stock takes that
 * reconcile the ledger with reality. One open count per workspace at a
 * time; the count sheet lives on the client until completion, which
 * stores the counted lines and writes one count_adjustment movement per
 * line (variance = counted - ledger balance, in the ingredient's base
 * unit) through InventoryMovementsService on the same transaction.
 * Accepts either the shared db instance or a transaction executor.
 */
class StockCountsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns the workspace's stock counts, newest first (the open count is
   * the workspace's most recent one by construction).
   */
  async getStockCounts(
    props: GetStockCountsProps,
  ): Promise<GetStockCountsResponse> {
    const counts = await this.db
      .select()
      .from(stockCounts)
      .where(eq(stockCounts.workspaceId, props.filters.workspaceId))
      .orderBy(desc(stockCounts.createdAt));

    return { counts };
  }

  /**
   * Opens a stock count — one at a time per workspace (a second open count
   * raises `ConflictError` on the partial unique index). A
   * `stock_count.created` activity row and an `inventory.stock_count.created`
   * event are written on the same transaction.
   *
   * Returns null when the workspace does not exist.
   */
  async createStockCount(
    props: CreateStockCountProps,
  ): Promise<CreateStockCountResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { count: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { count, event } = await this.db.transaction(async (tx) => {
        const [count] = await tx
          .insert(stockCounts)
          .values({ workspaceId: props.workspaceId })
          .returning();

        if (!count) {
          throw new InternalError("stock count insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(stockCountActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: count.id,
          after: count,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "inventory.stock_count.created",
          payload: { stockCountId: count.id },
          actorUserId: props.userId,
        });

        return { count, event };
      });

      dispatchDomainEvent(event);

      return { count };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "this workspace already has an open stock count — complete it first",
        );
      }

      throw error;
    }
  }

  /**
   * Completes the open stock count from the counted lines: each line's
   * theoretical balance is read from the ledger, the counted quantity is
   * converted into the ingredient's base unit, and the variance
   * (counted - theoretical) is appended as one count_adjustment movement
   * (source: this count) through InventoryMovementsService — on the same
   * transaction, so the count, its lines, and the adjustments commit
   * together. Zero-variance lines still write their movement (the count is
   * the reconciliation record). The count flips to completed with
   * completed_at. A `stock_count.completed` activity row, one
   * `inventory.stock_count.completed` event, and one
   * `inventory.movement.recorded` event per line are written on the same
   * transaction and dispatched post-commit.
   *
   * Returns null when the count does not exist in this workspace; raises
   * ConflictError when it is not open, and NotFoundError/ConflictError
   * for foreign ingredients / missing unit conversions.
   */
  async completeStockCount(
    props: CompleteStockCountProps,
  ): Promise<CompleteStockCountResponse> {
    const [existing] = await this.db
      .select()
      .from(stockCounts)
      .where(
        and(
          eq(stockCounts.id, props.id),
          eq(stockCounts.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    if (!existing) {
      return { count: null };
    }

    if (existing.status !== "open") {
      throw new ConflictError("only an open stock count can be completed");
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { count: null };
    }

    const ingredientIds = props.lines.map((line) => line.ingredientId);

    if (new Set(ingredientIds).size !== ingredientIds.length) {
      throw new ConflictError(
        "each ingredient may appear on at most one line of a stock count",
      );
    }

    const ingredientRows = await this.db
      .select()
      .from(ingredients)
      .where(
        and(
          eq(ingredients.workspaceId, props.workspaceId),
          inArray(ingredients.id, ingredientIds),
        ),
      );
    const ingredientsById = new Map(
      ingredientRows.map((row) => [row.id, row] as const),
    );

    for (const line of props.lines) {
      const ingredient = ingredientsById.get(line.ingredientId);

      if (!ingredient) {
        throw new NotFoundError("ingredient not found in this workspace");
      }
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { count, events, lineResults } = await this.db.transaction(
      async (tx) => {
      // The ledger writer runs on this transaction's executor, so the
      // count adjustments commit (or roll back) with the count itself.
      const movements = new InventoryMovementsService(tx);
      const events: Array<Awaited<ReturnType<EventLogger["record"]>>> = [];
      const lineResults: Array<z.infer<typeof completedLineSchema>> = [];

      for (const line of props.lines) {
        const ingredient = ingredientsById.get(line.ingredientId);

        if (!ingredient) {
          throw new InternalError("validated count ingredient is missing");
        }

        const countedBase = await convertQuantityToBase(
          tx,
          props.workspaceId,
          line.quantity,
          line.unit,
          ingredient.baseUnit,
        );

        const [balanceRow] = await tx
          .select({
            balance: sql`coalesce(sum(${stockMovements.quantity}), 0)`,
          })
          .from(stockMovements)
          .where(
            and(
              eq(stockMovements.workspaceId, props.workspaceId),
              eq(stockMovements.ingredientId, line.ingredientId),
            ),
          );

        const theoretical = Number(balanceRow?.balance ?? 0);
        const variance = countedBase - theoretical;

        await tx.insert(stockCountLines).values({
          stockCountId: props.id,
          ingredientId: line.ingredientId,
          countedQuantity: line.quantity,
          unit: line.unit,
        });

        const { event: movementEvent } = await movements.recordMovement({
          workspaceId: props.workspaceId,
          ingredientId: line.ingredientId,
          type: "count_adjustment",
          quantity: variance,
          unit: ingredient.baseUnit,
          sourceType: "stock_count",
          sourceId: props.id,
          actorUserId: props.userId,
        });

        events.push(movementEvent);

        lineResults.push({
          ingredientId: line.ingredientId,
          ingredientName: ingredient.name,
          countedQuantity: line.quantity,
          unit: line.unit,
          theoretical,
          variance,
        });
      }

      const [count] = await tx
        .update(stockCounts)
        .set({ status: "completed", completedAt: new Date() })
        .where(
          and(
            eq(stockCounts.id, props.id),
            eq(stockCounts.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!count) {
        throw new InternalError("stock count completion returned no row");
      }

      await new ActivityLogger(tx).recordChange(stockCountActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "completed",
        entityId: count.id,
        before: existing,
        after: count,
        summary: `${actorLabel} completed a stock count (${props.lines.length} lines)`,
      });

      events.push(
        await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "inventory.stock_count.completed",
          payload: { stockCountId: count.id },
          actorUserId: props.userId,
        }),
      );

      return { count, events, lineResults };
    });

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { count: { ...count, lines: lineResults } };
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
  CompleteStockCountInput,
  CompleteStockCountProps,
  CompleteStockCountResponse,
  GetStockCountsFilters,
  GetStockCountsProps,
  GetStockCountsResponse,
  CreateStockCountProps,
  CreateStockCountResponse,
};
export {
  completeStockCountSchema,
  completeStockCountResponseSchema,
  getStockCountsFiltersSchema,
  getStockCountsResponseSchema,
  createStockCountResponseSchema,
  StockCountsService,
};
