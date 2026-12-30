import { z } from "@hono/zod-openapi";
import { and, asc, count, desc, eq, gte, ilike, inArray, lte } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { ingredients } from "../db/schemas/ingredients";
import {
  purchaseOrderLines,
  selectPurchaseOrderLineSchema,
} from "../db/schemas/purchaseOrderLines";
import {
  purchaseOrderStatuses,
  purchaseOrders,
  selectPurchaseOrderSchema,
} from "../db/schemas/purchaseOrders";
import { suppliers } from "../db/schemas/suppliers";
import { workspaces } from "../db/schemas/workspaces";
import { purchaseOrderActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { dispatchDomainEvent } from "../events/bus";
import { InternalError } from "../utils/InternalError";
import { NotFoundError } from "../utils/NotFoundError";
import { resolveConversionFactor } from "./inventory/unitConversions";
import { InventoryMovementsService } from "./inventoryMovementsService";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const purchaseOrderLineInputSchema = z.object({
  ingredientId: z.uuid(),
  quantity: z.number().positive(),
  unit: z.string().min(1).max(50),
  // Integer minor units per the line's unit.
  unitCost: z.number().int().min(0),
});

const createPurchaseOrderSchema = z.object({
  supplierId: z.uuid(),
  expectedAt: z.coerce.date().nullable().optional(),
  reference: z.string().min(1).max(100).nullable().optional(),
  lines: z.array(purchaseOrderLineInputSchema).min(1),
});

type CreatePurchaseOrderInput = z.infer<typeof createPurchaseOrderSchema>;

type CreatePurchaseOrderProps = CreatePurchaseOrderInput & {
  workspaceId: string;
  userId: string;
};

const purchaseOrderDetailSchema = selectPurchaseOrderSchema.extend({
  supplierName: z.string(),
  lines: z.array(selectPurchaseOrderLineSchema),
});

const createPurchaseOrderResponseSchema = z.object({
  purchaseOrder: purchaseOrderDetailSchema.nullable(),
});

type CreatePurchaseOrderResponse = z.infer<
  typeof createPurchaseOrderResponseSchema
>;

type PurchaseOrderDetail = z.infer<typeof purchaseOrderDetailSchema>;

const updatePurchaseOrderSchema = z.object({
  supplierId: z.uuid().optional(),
  expectedAt: z.coerce.date().nullable().optional(),
  reference: z.string().min(1).max(100).nullable().optional(),
  // When present, the order's lines are replaced wholesale (same
  // validation as create: workspace ingredients, unique per ingredient,
  // declared unit conversion).
  lines: z.array(purchaseOrderLineInputSchema).min(1).optional(),
});

type UpdatePurchaseOrderInput = z.infer<typeof updatePurchaseOrderSchema>;

type UpdatePurchaseOrderProps = UpdatePurchaseOrderInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updatePurchaseOrderResponseSchema = z.object({
  purchaseOrder: purchaseOrderDetailSchema.nullable(),
});

type UpdatePurchaseOrderResponse = z.infer<
  typeof updatePurchaseOrderResponseSchema
>;

const getPurchaseOrdersFiltersSchema = z.object({
  workspaceId: z.uuid(),
  status: z.enum(purchaseOrderStatuses).optional(),
  supplierId: z.uuid().optional(),
  // Case-insensitive substring match on the supplier's name.
  supplierName: z.string().min(1).max(100).optional(),
  // The expected-delivery window (the column is a timestamp; orders with a
  // null expected_at are excluded when either bound is given).
  expectedFrom: z.coerce.date().optional(),
  expectedTo: z.coerce.date().optional(),
  // limit is capped at 100 and defaults to 50; total is the unpaginated
  // match count.
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
});

type GetPurchaseOrdersFilters = z.infer<
  typeof getPurchaseOrdersFiltersSchema
>;

type GetPurchaseOrdersProps = {
  filters: GetPurchaseOrdersFilters;
};

const purchaseOrderSummarySchema = selectPurchaseOrderSchema.extend({
  supplierName: z.string(),
});

const getPurchaseOrdersResponseSchema = z.object({
  purchaseOrders: z.array(purchaseOrderSummarySchema),
  // The unpaginated match count, for page math on the client.
  total: z.number().int().min(0),
});

type GetPurchaseOrdersResponse = z.infer<typeof getPurchaseOrdersResponseSchema>;

type GetPurchaseOrderByIdProps = {
  id: string;
  workspaceId: string;
};

const getPurchaseOrderByIdResponseSchema = z.object({
  purchaseOrder: purchaseOrderDetailSchema.nullable(),
});

type GetPurchaseOrderByIdResponse = z.infer<
  typeof getPurchaseOrderByIdResponseSchema
>;

const receivePurchaseOrderSchema = z.object({
  // The additional amount received now, per line (in the line's ordered
  // unit) — partial receives accumulate until the order is closed.
  lines: z
    .array(
      z.object({
        lineId: z.uuid(),
        quantity: z.number().positive(),
      }),
    )
    .min(1),
});

type ReceivePurchaseOrderInput = z.infer<typeof receivePurchaseOrderSchema>;

type ReceivePurchaseOrderProps = ReceivePurchaseOrderInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const receivePurchaseOrderResponseSchema = z.object({
  purchaseOrder: purchaseOrderDetailSchema.nullable(),
});

type ReceivePurchaseOrderResponse = z.infer<
  typeof receivePurchaseOrderResponseSchema
>;

type TransitionProps = GetPurchaseOrderByIdProps & {
  userId: string;
};

const transitionResponseSchema = z.object({
  purchaseOrder: purchaseOrderSummarySchema.nullable(),
});

type TransitionResponse = z.infer<typeof transitionResponseSchema>;

/**
 * Data access service for purchase orders — the supplier-order lifecycle
 * (draft -> sent -> received -> closed, cancelled from draft/sent) and the
 * receive flow that turns deliveries into ledger movements.
 *
 * Receiving is additive: each call carries the additional amount received
 * now per line, accumulates it on `received_quantity`, and writes one
 * `receipt` movement per line through InventoryMovementsService (the single
 * ledger writer) on the same transaction. Over-receiving is allowed — the
 * ledger is the truth, not the ordered quantity. Every transition writes
 * its purchase_order activity row and inventory.purchase_order.* event on
 * the same transaction. Accepts either the shared db instance or a
 * transaction executor.
 */
class PurchaseOrdersService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns a page of the workspace's purchase orders, newest first, with
   * the supplier names. Lines are not included — the by-id read carries
   * them. Filterable by status, supplier (exact id or case-insensitive
   * name substring), and an expected-delivery window (expectedFrom /
   * expectedTo); limit/offset paginate (limit capped at 100, default 50)
   * and total is the unpaginated match count.
   */
  async getPurchaseOrders(
    props: GetPurchaseOrdersProps,
  ): Promise<GetPurchaseOrdersResponse> {
    const conditions = [eq(purchaseOrders.workspaceId, props.filters.workspaceId)];

    if (props.filters.status) {
      conditions.push(eq(purchaseOrders.status, props.filters.status));
    }

    if (props.filters.supplierId) {
      conditions.push(eq(purchaseOrders.supplierId, props.filters.supplierId));
    }

    if (props.filters.supplierName) {
      conditions.push(
        ilike(suppliers.name, `%${props.filters.supplierName}%`),
      );
    }

    if (props.filters.expectedFrom) {
      conditions.push(
        gte(purchaseOrders.expectedAt, props.filters.expectedFrom),
      );
    }

    if (props.filters.expectedTo) {
      conditions.push(lte(purchaseOrders.expectedAt, props.filters.expectedTo));
    }

    const where = and(...conditions);

    const [countRow] = await this.db
      .select({ total: count() })
      .from(purchaseOrders)
      .innerJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
      .where(where);

    const rows = await this.db
      .select({ purchaseOrder: purchaseOrders, supplierName: suppliers.name })
      .from(purchaseOrders)
      .innerJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
      .where(where)
      .orderBy(desc(purchaseOrders.createdAt))
      .limit(props.filters.limit ?? 50)
      .offset(props.filters.offset ?? 0);

    return {
      purchaseOrders: rows.map((row) => ({
        ...row.purchaseOrder,
        supplierName: row.supplierName,
      })),
      total: countRow?.total ?? 0,
    };
  }

  /**
   * Returns a single purchase order with its lines, scoped to the
   * workspace, or null when the id is unknown or belongs to another
   * workspace.
   */
  async getPurchaseOrderById(
    props: GetPurchaseOrderByIdProps,
  ): Promise<GetPurchaseOrderByIdResponse> {
    const [row] = await this.db
      .select({ purchaseOrder: purchaseOrders, supplierName: suppliers.name })
      .from(purchaseOrders)
      .innerJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
      .where(
        and(
          eq(purchaseOrders.id, props.id),
          eq(purchaseOrders.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    if (!row) {
      return { purchaseOrder: null };
    }

    const lines = await this.db
      .select()
      .from(purchaseOrderLines)
      .where(eq(purchaseOrderLines.purchaseOrderId, props.id))
      .orderBy(asc(purchaseOrderLines.createdAt));

    return {
      purchaseOrder: {
        ...row.purchaseOrder,
        supplierName: row.supplierName,
        lines,
      },
    };
  }

  /**
   * Creates a draft purchase order with its lines. The supplier and every
   * ingredient must belong to the workspace; each line's unit must have an
   * explicit conversion to the ingredient's base unit (validated now so the
   * receive flow can never fail on a missing pair); an ingredient may
   * appear on at most one line. A `purchase_order.created` activity row and
   * an `inventory.purchase_order.created` event are written on the same
   * transaction.
   *
   * Returns null when the workspace does not exist; raises NotFoundError for
   * a foreign supplier or ingredient and ConflictError for a duplicate line
   * ingredient or a missing unit conversion.
   */
  async createPurchaseOrder(
    props: CreatePurchaseOrderProps,
  ): Promise<CreatePurchaseOrderResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { purchaseOrder: null };
    }

    const supplier = await this.resolveSupplier(props.workspaceId, props.supplierId);

    await this.validateLines(props.workspaceId, props.lines);

    const actorLabel = await this.getActorLabel(props.userId);

    const { purchaseOrder, event } = await this.db.transaction(async (tx) => {
      const [purchaseOrder] = await tx
        .insert(purchaseOrders)
        .values({
          workspaceId: props.workspaceId,
          supplierId: props.supplierId,
          expectedAt: props.expectedAt ?? null,
          reference: props.reference ?? null,
        })
        .returning();

      if (!purchaseOrder) {
        throw new InternalError("purchase order insert returned no row");
      }

      await tx.insert(purchaseOrderLines).values(
        props.lines.map((line) => ({
          purchaseOrderId: purchaseOrder.id,
          ingredientId: line.ingredientId,
          quantity: line.quantity,
          unit: line.unit,
          unitCost: line.unitCost,
        })),
      );

      await new ActivityLogger(tx).recordChange(purchaseOrderActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "created",
        entityId: purchaseOrder.id,
        after: purchaseOrder,
        summary: `${actorLabel} created purchase order for supplier "${supplier.name}" (${props.lines.length} lines)`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "inventory.purchase_order.created",
        payload: { purchaseOrderId: purchaseOrder.id },
        actorUserId: props.userId,
      });

      return { purchaseOrder, event };
    });

    dispatchDomainEvent(event);

    return { purchaseOrder: await this.attachLines(purchaseOrder) };
  }

  /**
   * Updates a draft purchase order's header fields (supplier, expected
   * delivery, reference) and/or replaces its lines. Only a draft can be
   * edited — once sent the supplier holds the document, so any other
   * status is a conflict (cancel it and create a new order instead).
   * Provided lines are rewritten wholesale under create's validation.
   * A no-change request returns the current row without writing an audit
   * row. A `purchase_order.updated` activity row with the field diff and
   * an `inventory.purchase_order.updated` event are written on the same
   * transaction.
   *
   * Returns null when the order does not exist in this workspace; raises
   * ConflictError for a non-draft order, a duplicate line ingredient, or a
   * missing unit conversion, and NotFoundError for a foreign supplier or
   * ingredient.
   */
  async updatePurchaseOrder(
    props: UpdatePurchaseOrderProps,
  ): Promise<UpdatePurchaseOrderResponse> {
    const { purchaseOrder: existing } = await this.getPurchaseOrderById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { purchaseOrder: null };
    }

    if (existing.status !== "draft") {
      throw new ConflictError(
        `a ${existing.status} purchase order cannot be edited — only drafts can be updated`,
      );
    }

    const values: Partial<typeof purchaseOrders.$inferInsert> = {};

    if (
      props.supplierId !== undefined &&
      props.supplierId !== existing.supplierId
    ) {
      values.supplierId = props.supplierId;
    }

    if (
      props.expectedAt !== undefined &&
      props.expectedAt?.getTime() !== existing.expectedAt?.getTime()
    ) {
      values.expectedAt = props.expectedAt ?? null;
    }

    if (props.reference !== undefined && props.reference !== existing.reference) {
      values.reference = props.reference ?? null;
    }

    const linesChanged =
      props.lines !== undefined &&
      this.lineSignature(props.lines) !==
        this.lineSignature(
          existing.lines.map((line) => ({
            ingredientId: line.ingredientId,
            quantity: line.quantity,
            unit: line.unit,
            unitCost: line.unitCost,
          })),
        );

    if (Object.keys(values).length === 0 && !linesChanged) {
      return { purchaseOrder: existing };
    }

    const supplier = await this.resolveSupplier(
      props.workspaceId,
      values.supplierId ?? existing.supplierId,
    );

    if (linesChanged && props.lines) {
      await this.validateLines(props.workspaceId, props.lines);
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { purchaseOrder: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { purchaseOrder, event } = await this.db.transaction(async (tx) => {
      let purchaseOrder: typeof purchaseOrders.$inferSelect = existing;

      // Only write when the header changed; a lines-only patch skips it.
      if (Object.keys(values).length > 0) {
        const [updated] = await tx
          .update(purchaseOrders)
          .set(values)
          .where(
            and(
              eq(purchaseOrders.id, props.id),
              eq(purchaseOrders.workspaceId, props.workspaceId),
            ),
          )
          .returning();

        if (!updated) {
          throw new InternalError("purchase order update returned no row");
        }

        purchaseOrder = updated;
      }

      if (props.lines) {
        await tx
          .delete(purchaseOrderLines)
          .where(eq(purchaseOrderLines.purchaseOrderId, props.id));

        await tx.insert(purchaseOrderLines).values(
          props.lines.map((line) => ({
            purchaseOrderId: purchaseOrder.id,
            ingredientId: line.ingredientId,
            quantity: line.quantity,
            unit: line.unit,
            unitCost: line.unitCost,
          })),
        );
      }

      await new ActivityLogger(tx).recordChange(purchaseOrderActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "updated",
        entityId: purchaseOrder.id,
        before: existing,
        after: purchaseOrder,
        summary: `${actorLabel} updated purchase order for supplier "${supplier.name}"${
          props.lines ? ` (${props.lines.length} lines)` : ""
        }`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "inventory.purchase_order.updated",
        payload: { purchaseOrderId: purchaseOrder.id },
        actorUserId: props.userId,
      });

      return { purchaseOrder, event };
    });

    dispatchDomainEvent(event);

    return { purchaseOrder: await this.attachLines(purchaseOrder) };
  }

  /**
   * A content signature for the replace-lines no-change check: the same
   * ingredient/quantity/unit/cost set (order-insensitive) counts as
   * unchanged, so a redundant lines patch writes no audit row.
   */
  private lineSignature(
    lines: Array<{
      ingredientId: string;
      quantity: number;
      unit: string;
      unitCost: number;
    }>,
  ) {
    return lines
      .map(
        (line) =>
          `${line.ingredientId}|${line.quantity}|${line.unit}|${line.unitCost}`,
      )
      .sort()
      .join("\n");
  }

  /**
   * Moves a draft order to `sent`. A `purchase_order.sent` activity row and
   * an `inventory.purchase_order.sent` event are written on the same
   * transaction.
   *
   * Returns null when the order does not exist in this workspace; raises
   * ConflictError from any other status.
   */
  async sendPurchaseOrder(props: TransitionProps): Promise<TransitionResponse> {
    return this.transition(props, {
      from: ["draft"],
      to: "sent",
      event: "inventory.purchase_order.sent",
    });
  }

  /**
   * Receives goods: each call carries the additional amount received now
   * per line (in the line's ordered unit), accumulates it on
   * `received_quantity`, and writes one `receipt` movement per line through
   * InventoryMovementsService on the same transaction — the movement's
   * `unit_cost` normalizes the line's per-ordered-unit cost to a per-base-
   * unit integer (rounded half-up). Allowed while the order is `sent` or
   * `received` (partial receives until closed); the first receive flips
   * the status to `received` and stamps `received_at`. Over-receiving is
   * allowed — the ledger is the truth. A `purchase_order.received` activity
   * row, one `inventory.purchase_order.received` event, and one
   * `inventory.movement.recorded` event per line are written on the same
   * transaction and dispatched post-commit.
   *
   * Returns null when the order does not exist in this workspace; raises
   * ConflictError from an illegal status and NotFoundError for a line that
   * is not part of the order.
   */
  async receivePurchaseOrder(
    props: ReceivePurchaseOrderProps,
  ): Promise<ReceivePurchaseOrderResponse> {
    const { purchaseOrder: existing } = await this.getPurchaseOrderById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { purchaseOrder: null };
    }

    if (existing.status !== "sent" && existing.status !== "received") {
      throw new ConflictError(
        `a ${existing.status} purchase order cannot be received — send it first, or cancel/close it instead`,
      );
    }

    const lineIds = props.lines.map((line) => line.lineId);
    const lineRows = await this.db
      .select()
      .from(purchaseOrderLines)
      .where(eq(purchaseOrderLines.purchaseOrderId, props.id));

    const linesById = new Map(lineRows.map((line) => [line.id, line] as const));

    for (const receiveLine of props.lines) {
      if (!linesById.has(receiveLine.lineId)) {
        throw new NotFoundError(
          "a received line does not belong to this purchase order",
        );
      }
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { purchaseOrder: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const ingredientsById = await this.loadIngredients(
      props.workspaceId,
      lineRows.map((line) => line.ingredientId),
    );

    const { purchaseOrder, events } = await this.db.transaction(async (tx) => {
      // The ledger writer runs on this transaction's executor, so the
      // receipt movements commit (or roll back) with the order update.
      const movements = new InventoryMovementsService(tx);
      const events: Array<Awaited<ReturnType<EventLogger["record"]>>> = [];

      for (const receiveLine of props.lines) {
        const line = linesById.get(receiveLine.lineId);

        if (!line) {
          throw new InternalError("validated receive line is missing");
        }

        const ingredient = ingredientsById.get(line.ingredientId);

        if (!ingredient) {
          throw new InternalError("validated ingredient is missing");
        }

        const factor = await resolveConversionFactor(
          tx,
          props.workspaceId,
          line.unit,
          ingredient.baseUnit,
        );

        if (factor === null) {
          throw new ConflictError(
            `no unit conversion from "${line.unit}" to "${ingredient.baseUnit}" is declared in this workspace`,
          );
        }

        const [updatedLine] = await tx
          .update(purchaseOrderLines)
          .set({ receivedQuantity: line.receivedQuantity + receiveLine.quantity })
          .where(eq(purchaseOrderLines.id, line.id))
          .returning();

        if (!updatedLine) {
          throw new InternalError("purchase order line update returned no row");
        }

        const { event: movementEvent } = await movements.recordMovement({
          workspaceId: props.workspaceId,
          ingredientId: line.ingredientId,
          type: "receipt",
          quantity: receiveLine.quantity,
          unit: line.unit,
          // Per-base-unit integer minor units, normalized from the line's
          // per-ordered-unit cost (rounded half-up); exact per-unit
          // accounting stays on the purchase order line.
          unitCost: Math.round(line.unitCost / factor),
          sourceType: "purchase_order",
          sourceId: props.id,
          actorUserId: props.userId,
        });

        events.push(movementEvent);
      }

      const [purchaseOrder] = await tx
        .update(purchaseOrders)
        .set({
          status: "received",
          receivedAt: existing.receivedAt ?? new Date(),
        })
        .where(
          and(
            eq(purchaseOrders.id, props.id),
            eq(purchaseOrders.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!purchaseOrder) {
        throw new InternalError("purchase order receive returned no row");
      }

      await new ActivityLogger(tx).recordChange(purchaseOrderActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "received",
        entityId: purchaseOrder.id,
        before: existing,
        after: purchaseOrder,
        summary: `${actorLabel} received goods on purchase order (${props.lines.length} lines)`,
      });

      events.push(
        await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "inventory.purchase_order.received",
          payload: { purchaseOrderId: purchaseOrder.id },
          actorUserId: props.userId,
        }),
      );

      return { purchaseOrder, events };
    });

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { purchaseOrder: await this.attachLines(purchaseOrder) };
  }

  /**
   * Closes a received order — the bookkeeping end state; partial receives
   * stop with it. A `purchase_order.closed` activity row and an
   * `inventory.purchase_order.closed` event are written on the same
   * transaction.
   *
   * Returns null when the order does not exist in this workspace; raises
   * ConflictError from any other status.
   */
  async closePurchaseOrder(props: TransitionProps): Promise<TransitionResponse> {
    return this.transition(props, {
      from: ["received"],
      to: "closed",
      event: "inventory.purchase_order.closed",
    });
  }

  /**
   * Cancels a draft or sent order (never one already receiving goods). A
   * `purchase_order.cancelled` activity row and an
   * `inventory.purchase_order.cancelled` event are written on the same
   * transaction.
   *
   * Returns null when the order does not exist in this workspace; raises
   * ConflictError from any other status.
   */
  async cancelPurchaseOrder(
    props: TransitionProps,
  ): Promise<TransitionResponse> {
    return this.transition(props, {
      from: ["draft", "sent"],
      to: "cancelled",
      event: "inventory.purchase_order.cancelled",
    });
  }

  /**
   * The shared transition machinery: every legal transition is a single
   * status flip with its audit row and event on one transaction. A
   * no-change request (same status) returns the current row without
   * writing anything.
   */
  private async transition(
    props: TransitionProps,
    config: {
      from: Array<typeof purchaseOrders.$inferSelect.status>;
      to: typeof purchaseOrders.$inferSelect.status;
      event: "inventory.purchase_order.sent" | "inventory.purchase_order.closed" | "inventory.purchase_order.cancelled";
    },
  ): Promise<TransitionResponse> {
    const [existing] = await this.db
      .select({ purchaseOrder: purchaseOrders, supplierName: suppliers.name })
      .from(purchaseOrders)
      .innerJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
      .where(
        and(
          eq(purchaseOrders.id, props.id),
          eq(purchaseOrders.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    if (!existing) {
      return { purchaseOrder: null };
    }

    if (existing.purchaseOrder.status === config.to) {
      return { purchaseOrder: { ...existing.purchaseOrder, supplierName: existing.supplierName } };
    }

    if (!config.from.includes(existing.purchaseOrder.status)) {
      throw new ConflictError(
        `a ${existing.purchaseOrder.status} purchase order cannot move to ${config.to}`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { purchaseOrder: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { purchaseOrder, event } = await this.db.transaction(async (tx) => {
      const [purchaseOrder] = await tx
        .update(purchaseOrders)
        .set({ status: config.to })
        .where(
          and(
            eq(purchaseOrders.id, props.id),
            eq(purchaseOrders.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!purchaseOrder) {
        throw new InternalError("purchase order transition returned no row");
      }

      await new ActivityLogger(tx).recordChange(purchaseOrderActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: config.to === "sent" ? "sent" : config.to === "closed" ? "closed" : "cancelled",
        entityId: purchaseOrder.id,
        before: existing.purchaseOrder,
        after: purchaseOrder,
        summary: `${actorLabel} moved purchase order for supplier "${existing.supplierName}" to ${config.to}`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: config.event,
        payload: { purchaseOrderId: purchaseOrder.id },
        actorUserId: props.userId,
      });

      return { purchaseOrder, event };
    });

    dispatchDomainEvent(event);

    return {
      purchaseOrder: { ...purchaseOrder, supplierName: existing.supplierName },
    };
  }

  /**
   * Loads the detail read's lines for a purchase order row.
   */
  private async attachLines(
    purchaseOrder: typeof purchaseOrders.$inferSelect,
  ): Promise<PurchaseOrderDetail> {
    const [supplier] = await this.db
      .select({ name: suppliers.name })
      .from(suppliers)
      .where(eq(suppliers.id, purchaseOrder.supplierId))
      .limit(1);

    const lines = await this.db
      .select()
      .from(purchaseOrderLines)
      .where(eq(purchaseOrderLines.purchaseOrderId, purchaseOrder.id))
      .orderBy(asc(purchaseOrderLines.createdAt));

    return {
      ...purchaseOrder,
      supplierName: supplier?.name ?? "unknown supplier",
      lines,
    };
  }

  /**
   * Resolves the order's supplier scoped to the workspace. Raises
   * NotFoundError for a foreign or unknown supplier.
   */
  private async resolveSupplier(workspaceId: string, supplierId: string) {
    const [supplier] = await this.db
      .select({ id: suppliers.id, name: suppliers.name })
      .from(suppliers)
      .where(
        and(
          eq(suppliers.id, supplierId),
          eq(suppliers.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    if (!supplier) {
      throw new NotFoundError("supplier not found in this workspace");
    }

    return supplier;
  }

  /**
   * The shared line validation (used by create and update): each
   * ingredient must belong to the workspace, may appear on at most one
   * line, and each line's unit must have an explicit conversion to the
   * ingredient's base unit (validated now so the receive flow can never
   * fail on a missing pair).
   */
  private async validateLines(
    workspaceId: string,
    lines: Array<{
      ingredientId: string;
      quantity: number;
      unit: string;
      unitCost: number;
    }>,
  ) {
    const ingredientIds = lines.map((line) => line.ingredientId);

    if (ingredientIds.length === 0) {
      return;
    }

    if (new Set(ingredientIds).size !== ingredientIds.length) {
      throw new ConflictError(
        "each ingredient may appear on at most one line of a purchase order",
      );
    }

    const ingredientRows = await this.db
      .select()
      .from(ingredients)
      .where(
        and(
          eq(ingredients.workspaceId, workspaceId),
          inArray(ingredients.id, ingredientIds),
        ),
      );
    const ingredientsById = new Map(
      ingredientRows.map((row) => [row.id, row] as const),
    );

    for (const line of lines) {
      const ingredient = ingredientsById.get(line.ingredientId);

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
  }

  /**
   * Loads ingredients by id scoped to the workspace (used by the receive
   * flow's base-unit resolution).
   */
  private async loadIngredients(workspaceId: string, ingredientIds: string[]) {
    if (ingredientIds.length === 0) {
      return new Map<string, typeof ingredients.$inferSelect>();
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

    return new Map(rows.map((row) => [row.id, row] as const));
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
  CreatePurchaseOrderInput,
  CreatePurchaseOrderProps,
  CreatePurchaseOrderResponse,
  GetPurchaseOrdersFilters,
  GetPurchaseOrdersProps,
  GetPurchaseOrdersResponse,
  GetPurchaseOrderByIdProps,
  GetPurchaseOrderByIdResponse,
  ReceivePurchaseOrderInput,
  ReceivePurchaseOrderProps,
  ReceivePurchaseOrderResponse,
  TransitionProps,
  TransitionResponse,
  PurchaseOrderDetail,
  UpdatePurchaseOrderInput,
  UpdatePurchaseOrderProps,
  UpdatePurchaseOrderResponse,
};
export {
  createPurchaseOrderSchema,
  createPurchaseOrderResponseSchema,
  getPurchaseOrdersFiltersSchema,
  getPurchaseOrdersResponseSchema,
  getPurchaseOrderByIdResponseSchema,
  receivePurchaseOrderSchema,
  receivePurchaseOrderResponseSchema,
  transitionResponseSchema,
  updatePurchaseOrderSchema,
  updatePurchaseOrderResponseSchema,
  PurchaseOrdersService,
};
