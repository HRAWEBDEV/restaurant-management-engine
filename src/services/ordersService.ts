import { z } from "@hono/zod-openapi";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  orders,
  orderStatuses,
  orderTypes,
  selectOrderSchema,
  type Order,
} from "../db/schemas/orders";
import {
  orderLineItems,
  selectOrderLineItemSchema,
} from "../db/schemas/orderLineItems";
import {
  orderLineItemModifiers,
  selectOrderLineItemModifierSchema,
} from "../db/schemas/orderLineItemModifiers";
import {
  courses,
  selectCourseSchema,
} from "../db/schemas/courses";
import {
  checks,
  selectCheckSchema,
} from "../db/schemas/checks";
import {
  checkLineItems,
} from "../db/schemas/checkLineItems";
import {
  orderDiscounts,
  selectOrderDiscountSchema,
} from "../db/schemas/orderDiscounts";
import {
  tableStateHistory,
} from "../db/schemas/tableStateHistory";
import { tables } from "../db/schemas/tables";
import { workspaces } from "../db/schemas/workspaces";
import { orderActivity, tableActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

type OrderStatus = (typeof orderStatuses)[number];
type OrderType = (typeof orderTypes)[number];

const createOrderSchema = z.object({
  type: z.enum(orderTypes),
  tableId: z.uuid().nullish(),
  customerName: z.string().min(1).max(100).nullish(),
  customerPhone: z.string().min(1).max(30).nullish(),
  notes: z.string().max(2000).nullish(),
});

type CreateOrderInput = z.infer<typeof createOrderSchema>;

type CreateOrderProps = CreateOrderInput & {
  workspaceId: string;
  userId: string;
};

const createOrderResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
});

type CreateOrderResponse = z.infer<typeof createOrderResponseSchema>;

const getOrdersFiltersSchema = z.object({
  workspaceId: z.uuid(),
  status: z.enum(orderStatuses).optional(),
  type: z.enum(orderTypes).optional(),
  tableId: z.uuid().optional(),
});

type GetOrdersFilters = z.infer<typeof getOrdersFiltersSchema>;

type GetOrdersProps = {
  filters: GetOrdersFilters;
};

const getOrdersResponseSchema = z.object({
  orders: z.array(selectOrderSchema),
});

type GetOrdersResponse = z.infer<typeof getOrdersResponseSchema>;

type GetOrderByIdProps = {
  id: string;
  workspaceId: string;
};

const getOrderLineItemSchema = selectOrderLineItemSchema.extend({
  modifiers: z.array(selectOrderLineItemModifierSchema),
});

type OrderLineItemWithModifiers = z.infer<typeof getOrderLineItemSchema>;

const getOrderCheckSchema = selectCheckSchema.extend({
  lineItemIds: z.array(z.uuid()),
});

type OrderCheckWithLines = z.infer<typeof getOrderCheckSchema>;

const getOrderByIdResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  lineItems: z.array(getOrderLineItemSchema),
  courses: z.array(selectCourseSchema),
  checks: z.array(getOrderCheckSchema),
  discounts: z.array(selectOrderDiscountSchema),
});

type GetOrderByIdResponse = z.infer<typeof getOrderByIdResponseSchema>;

type OrderAggregate = GetOrderByIdResponse;

type PlaceOrderProps = {
  id: string;
  workspaceId: string;
  userId: string;
  /** The version the caller saw (optimistic concurrency). */
  version: number;
};

const placeOrderResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
});

type PlaceOrderResponse = z.infer<typeof placeOrderResponseSchema>;

type CancelOrderProps = PlaceOrderProps;

const cancelOrderResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
});

type CancelOrderResponse = z.infer<typeof cancelOrderResponseSchema>;

const updateOrderInfoSchema = z.object({
  version: z.number().int().min(1),
  customerName: z.string().min(1).max(100).nullish(),
  customerPhone: z.string().min(1).max(30).nullish(),
  notes: z.string().max(2000).nullish(),
});

type UpdateOrderInfoInput = z.infer<typeof updateOrderInfoSchema>;

type UpdateOrderInfoProps = UpdateOrderInfoInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateOrderInfoResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
});

type UpdateOrderInfoResponse = z.infer<typeof updateOrderInfoResponseSchema>;

type CompleteOrderProps = {
  id: string;
  workspaceId: string;
  userId: string | null;
};

/**
 * Data access service for the order lifecycle — create (with the
 * per-workspace order number sequence), the aggregate read, listing,
 * place, cancel, info edits, and the completion guard Phase 6's payment
 * events drive (docs/plan/04-orders.md).
 *
 * Every mutation enforces optimistic concurrency: the caller sends the
 * `version` it saw and a mismatch raises `ConflictError`. Mutations write
 * the `order_*` activity rows and `order.*` events on the same transaction
 * and dispatch post-commit. Line items, courses, checks, and discounts
 * live in their own services; the shared totals writer is
 * `recalculateOrderTotals`.
 */
class OrdersService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Creates a draft order: server-allocated per-workspace order number
   * (max + 1, retried on the unique constraint), public status token,
   * version 1, zero totals, and the default "Check 1". The table, when
   * supplied, must be an active, unmerged table of the workspace —
   * attaching is validated here, seating is validated at place time.
   *
   * Returns null when the workspace or table does not exist.
   */
  async createOrder(props: CreateOrderProps): Promise<CreateOrderResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null };
    }

    let table: typeof tables.$inferSelect | null = null;

    if (props.tableId) {
      table = await this.getTable(props.tableId, props.workspaceId);

      if (!table) {
        return { order: null };
      }

      if (table.mergedIntoId) {
        throw new ConflictError(
          "an order cannot be attached to a merged table; split it out first",
        );
      }
    }

    const actorLabel = await this.getActorLabel(props.userId);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const { order, event } = await this.db.transaction(async (tx) => {
          const [order] = await tx
            .insert(orders)
            .values({
              workspaceId: props.workspaceId,
              // Per-workspace sequence: max + 1 evaluated at insert time;
              // a concurrent insert loses on the unique constraint and the
              // whole transaction retries.
              orderNumber: sql`(select coalesce(max(${orders.orderNumber}), 0) + 1 from ${orders} where ${orders.workspaceId} = ${props.workspaceId})`,
              type: props.type,
              status: "draft",
              version: 1,
              tableId: table?.id ?? null,
              customerName: props.customerName ?? null,
              customerPhone: props.customerPhone ?? null,
              publicToken: sql`gen_random_uuid()`,
              serverUserId: props.userId,
              notes: props.notes ?? null,
            })
            .returning();

          if (!order) {
            throw new InternalError("order insert returned no row");
          }

          const [check] = await tx
            .insert(checks)
            .values({
              orderId: order.id,
              name: "Check 1",
              status: "open",
            })
            .returning();

          if (!check) {
            throw new InternalError("default check insert returned no row");
          }

          await new ActivityLogger(tx).recordChange(orderActivity, {
            organizationId,
            workspaceId: props.workspaceId,
            actor: { userId: props.userId, label: actorLabel },
            action: "created",
            entityId: order.id,
            after: order,
          });

          const event = await new EventLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            type: "order.created",
            payload: { orderId: order.id },
            actorUserId: props.userId,
          });

          return { order, event };
        });

        dispatchDomainEvent(event);

        return { order };
      } catch (error) {
        if (isUniqueViolation(error) && attempt < 4) {
          // A concurrent insert claimed the same number; back off briefly
          // and recompute max + 1.
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          continue;
        }

        throw error;
      }
    }

    throw new InternalError("could not allocate an order number");
  }

  /**
   * The full aggregate read: the order row, its line items with their
   * frozen modifiers, its courses, its checks with the line assignments,
   * and its discounts (order- and check-level).
   *
   * Returns null when the order does not exist in this workspace.
   */
  async getOrderById(props: GetOrderByIdProps): Promise<GetOrderByIdResponse> {
    const [order] = await this.db
      .select()
      .from(orders)
      .where(
        and(eq(orders.id, props.id), eq(orders.workspaceId, props.workspaceId)),
      )
      .limit(1);

    if (!order) {
      return {
        order: null,
        lineItems: [],
        courses: [],
        checks: [],
        discounts: [],
      };
    }

    const [lineRows, courseRows, checkRows, discountRows] = await Promise.all([
      this.db
        .select()
        .from(orderLineItems)
        .where(eq(orderLineItems.orderId, order.id))
        .orderBy(asc(orderLineItems.createdAt)),
      this.db
        .select()
        .from(courses)
        .where(eq(courses.orderId, order.id))
        .orderBy(asc(courses.position)),
      this.db
        .select()
        .from(checks)
        .where(eq(checks.orderId, order.id))
        .orderBy(asc(checks.createdAt)),
      this.db
        .select({
          discount: orderDiscounts,
        })
        .from(orderDiscounts)
        .leftJoin(
          checks,
          and(eq(checks.id, orderDiscounts.checkId), eq(checks.orderId, order.id)),
        )
        .where(
          sql`(${orderDiscounts.orderId} = ${order.id}) or (${checks.orderId} = ${order.id})`,
        )
        .orderBy(asc(orderDiscounts.createdAt)),
    ]);

    const lineIds = lineRows.map((line) => line.id);
    const modifierRows =
      lineIds.length > 0
        ? await this.db
            .select()
            .from(orderLineItemModifiers)
            .where(inArray(orderLineItemModifiers.lineItemId, lineIds))
            .orderBy(asc(orderLineItemModifiers.id))
        : [];

    const assignmentRows =
      checkRows.length > 0
        ? await this.db
            .select({
              checkId: checkLineItems.checkId,
              lineItemId: checkLineItems.lineItemId,
            })
            .from(checkLineItems)
            .innerJoin(
              checks,
              and(
                eq(checks.id, checkLineItems.checkId),
                eq(checks.orderId, order.id),
              ),
            )
        : [];

    const modifiersByLine = new Map<string, OrderLineItemWithModifiers["modifiers"]>();
    for (const modifier of modifierRows) {
      const bucket = modifiersByLine.get(modifier.lineItemId);
      if (bucket) {
        bucket.push(modifier);
      } else {
        modifiersByLine.set(modifier.lineItemId, [modifier]);
      }
    }

    const linesByCheck = new Map<string, string[]>();
    for (const assignment of assignmentRows) {
      const bucket = linesByCheck.get(assignment.checkId);
      if (bucket) {
        bucket.push(assignment.lineItemId);
      } else {
        linesByCheck.set(assignment.checkId, [assignment.lineItemId]);
      }
    }

    return {
      order,
      lineItems: lineRows.map((line) => ({
        ...line,
        modifiers: modifiersByLine.get(line.id) ?? [],
      })),
      courses: courseRows,
      checks: checkRows.map((check) => ({
        ...check,
        lineItemIds: linesByCheck.get(check.id) ?? [],
      })),
      discounts: discountRows.map((row) => row.discount),
    };
  }

  /**
   * Lists the workspace's orders, newest first, with the optional
   * status/type/table filters.
   */
  async getOrders(props: GetOrdersProps): Promise<GetOrdersResponse> {
    const conditions = [eq(orders.workspaceId, props.filters.workspaceId)];

    if (props.filters.status) {
      conditions.push(eq(orders.status, props.filters.status));
    }

    if (props.filters.type) {
      conditions.push(eq(orders.type, props.filters.type));
    }

    if (props.filters.tableId) {
      conditions.push(eq(orders.tableId, props.filters.tableId));
    }

    const rows = await this.db
      .select()
      .from(orders)
      .where(and(...conditions))
      .orderBy(desc(orders.createdAt));

    return { orders: rows };
  }

  /**
   * Places a draft order (draft -> open). A dine-in order requires its
   * table: the table must be an active, unmerged table of the workspace in
   * the `seated` (or already `ordered`) state — a free table must be seated
   * first (the POS flow: seat, then order). Placing on a `seated` table
   * drives the floor's `seated -> ordered` edge on the same transaction
   * (history row, activity, `floor.table.state_changed` event).
   *
   * Returns null when the order or table does not exist in this workspace.
   */
  async placeOrder(props: PlaceOrderProps): Promise<PlaceOrderResponse> {
    const { order: existing } = await this.getOrderRow(props);

    if (!existing) {
      return { order: null };
    }

    if (existing.status !== "draft") {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot be placed; only a draft can`,
      );
    }

    this.assertVersion(existing, props.version);

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null };
    }

    let table: typeof tables.$inferSelect | null = null;

    if (existing.type === "dine_in") {
      if (!existing.tableId) {
        throw new ConflictError("a dine-in order requires a table");
      }

      table = await this.getTable(existing.tableId, props.workspaceId);

      if (!table) {
        return { order: null };
      }

      if (table.mergedIntoId) {
        throw new ConflictError(
          "a merged table cannot take an order; split it out first",
        );
      }

      if (table.state === "free") {
        throw new ConflictError(
          `table "${table.name}" is free; seat it before placing the order`,
        );
      }

      if (table.state !== "seated" && table.state !== "ordered") {
        throw new ConflictError(
          `table "${table.name}" is ${table.state}; only a seated table can take an order`,
        );
      }
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const nextVersion = existing.version + 1;

    const { order, events } = await this.db.transaction(async (tx) => {
      const events: Awaited<ReturnType<EventLogger["record"]>>[] = [];

      if (table && table.state === "seated") {
        const [orderedTable] = await tx
          .update(tables)
          .set({ state: "ordered" })
          .where(
            and(
              eq(tables.id, table.id),
              eq(tables.workspaceId, props.workspaceId),
            ),
          )
          .returning();

        if (!orderedTable) {
          throw new InternalError("order place returned no table");
        }

        await tx.insert(tableStateHistory).values({
          tableId: orderedTable.id,
          fromState: "seated",
          toState: "ordered",
          reason: `order #${existing.orderNumber} placed`,
          actorUserId: props.userId,
        });

        await new ActivityLogger(tx).recordChange(tableActivity, {
            organizationId,
            workspaceId: props.workspaceId,
            actor: { userId: props.userId, label: actorLabel },
            action: "state_changed",
            entityId: orderedTable.id,
            before: table,
            after: orderedTable,
            summary: `${actorLabel} moved table "${orderedTable.name}" from seated to ordered (order #${existing.orderNumber})`,
          },
        );

        const tableEvent = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "floor.table.state_changed",
          payload: { tableId: orderedTable.id },
          actorUserId: props.userId,
        });

        events.push(tableEvent);
        table = orderedTable;
      }

      const [order] = await tx
        .update(orders)
        .set({ status: "open", version: nextVersion })
        .where(
          and(eq(orders.id, props.id), eq(orders.workspaceId, props.workspaceId)),
        )
        .returning();

      if (!order) {
        throw new InternalError("order place returned no row");
      }

      await new ActivityLogger(tx).recordChange(orderActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "placed",
        entityId: order.id,
        before: existing,
        after: order,
      });

      const orderEvent = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "order.placed",
        payload: { orderId: order.id },
        actorUserId: props.userId,
      });

      events.push(orderEvent);

      return { order, events };
    });

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { order };
  }

  /**
   * Cancels an order from draft/open/in_progress — refused while any line
   * has fired (void the items first, so the kitchen story stays
   * consistent). Terminal statuses cannot be cancelled.
   *
   * Returns null when the order does not exist in this workspace.
   */
  async cancelOrder(props: CancelOrderProps): Promise<CancelOrderResponse> {
    const { order: existing } = await this.getOrderRow(props);

    if (!existing) {
      return { order: null };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot be cancelled`,
      );
    }

    this.assertVersion(existing, props.version);

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null };
    }

    const [fired] = await this.db
      .select({ id: orderLineItems.id })
      .from(orderLineItems)
      .where(
        and(
          eq(orderLineItems.orderId, existing.id),
          eq(orderLineItems.status, "fired"),
        ),
      )
      .limit(1);

    if (fired) {
      throw new ConflictError(
        "an order with fired items cannot be cancelled; void the fired items first",
      );
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { order, event } = await this.db.transaction(async (tx) => {
      const [order] = await tx
        .update(orders)
        .set({ status: "cancelled", version: existing.version + 1 })
        .where(
          and(eq(orders.id, props.id), eq(orders.workspaceId, props.workspaceId)),
        )
        .returning();

      if (!order) {
        throw new InternalError("order cancel returned no row");
      }

      await new ActivityLogger(tx).recordChange(orderActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "cancelled",
        entityId: order.id,
        before: existing,
        after: order,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "order.cancelled",
        payload: { orderId: order.id },
        actorUserId: props.userId,
      });

      return { order, event };
    });

    dispatchDomainEvent(event);

    return { order };
  }

  /**
   * Attaches customer contact info and/or notes to a non-terminal order.
   * A no-change request returns the current row without an audit row.
   * Recorded as an `order.updated` activity row (contact info is
   * configuration, not operational state — no event).
   *
   * Returns null when the order does not exist in this workspace.
   */
  async updateOrderInfo(
    props: UpdateOrderInfoProps,
  ): Promise<UpdateOrderInfoResponse> {
    const { order: existing } = await this.getOrderRow(props);

    if (!existing) {
      return { order: null };
    }

    if (existing.status === "completed" || existing.status === "cancelled") {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot be edited`,
      );
    }

    this.assertVersion(existing, props.version);

    const customerName =
      props.customerName === undefined
        ? existing.customerName
        : props.customerName;
    const customerPhone =
      props.customerPhone === undefined
        ? existing.customerPhone
        : props.customerPhone;
    const notes = props.notes === undefined ? existing.notes : props.notes;

    if (
      customerName === existing.customerName &&
      customerPhone === existing.customerPhone &&
      notes === existing.notes
    ) {
      return { order: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { order, event } = await this.db.transaction(async (tx) => {
      const [order] = await tx
        .update(orders)
        .set({
          customerName,
          customerPhone,
          notes,
          version: existing.version + 1,
        })
        .where(
          and(eq(orders.id, props.id), eq(orders.workspaceId, props.workspaceId)),
        )
        .returning();

      if (!order) {
        throw new InternalError("order info update returned no row");
      }

      await new ActivityLogger(tx).recordChange(orderActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "updated",
        entityId: order.id,
        before: existing,
        after: order,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "order.updated",
        payload: { orderId: order.id },
        actorUserId: props.userId,
      });

      return { order, event };
    });

    dispatchDomainEvent(event);

    return { order };
  }

  /**
   * The completion guard, driven by Phase 6's payment events (no route in
   * this phase): an order completes only when it is open/in_progress,
   * every check is paid or voided, and no line item is still unfired
   * (`placed`). Phase 6 calls this on check settlement.
   */
  async completeOrder(props: CompleteOrderProps): Promise<CancelOrderResponse> {
    const { order: existing } = await this.getOrderRow({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { order: null };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled" ||
      existing.status === "draft"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot be completed`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null };
    }

    const [unsettled] = await this.db
      .select({ id: checks.id })
      .from(checks)
      .where(and(eq(checks.orderId, existing.id), eq(checks.status, "open")))
      .limit(1);

    if (unsettled) {
      throw new ConflictError(
        "an order completes only when every check is paid or voided",
      );
    }

    const [unfired] = await this.db
      .select({ id: orderLineItems.id })
      .from(orderLineItems)
      .where(
        and(
          eq(orderLineItems.orderId, existing.id),
          eq(orderLineItems.status, "placed"),
        ),
      )
      .limit(1);

    if (unfired) {
      throw new ConflictError(
        "an order completes only when every item has fired (or been voided/comped)",
      );
    }

    const actorLabel = props.userId
      ? await this.getActorLabel(props.userId)
      : "system";

    const { order, event } = await this.db.transaction(async (tx) => {
      const [order] = await tx
        .update(orders)
        .set({ status: "completed", version: existing.version + 1 })
        .where(
          and(eq(orders.id, props.id), eq(orders.workspaceId, props.workspaceId)),
        )
        .returning();

      if (!order) {
        throw new InternalError("order completion returned no row");
      }

      await new ActivityLogger(tx).recordChange(orderActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "completed",
        entityId: order.id,
        before: existing,
        after: order,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "order.completed",
        payload: { orderId: order.id },
        actorUserId: props.userId,
      });

      return { order, event };
    });

    dispatchDomainEvent(event);

    return { order };
  }

  /**
   * Reads the order row for a mutation, scoped to the workspace.
   */
  private async getOrderRow(props: { id: string; workspaceId: string }) {
    const [order] = await this.db
      .select()
      .from(orders)
      .where(
        and(eq(orders.id, props.id), eq(orders.workspaceId, props.workspaceId)),
      )
      .limit(1);

    return { order: order ?? null };
  }

  /**
   * The optimistic concurrency check shared by every mutating service:
   * the caller's seen version must match the row's current version.
   */
  private assertVersion(existing: Order, version: number) {
    if (existing.version !== version) {
      throw new ConflictError(
        `order version mismatch: expected ${version}, current ${existing.version}`,
      );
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

  private async getTable(tableId: string, workspaceId: string) {
    const [table] = await this.db
      .select()
      .from(tables)
      .where(and(eq(tables.id, tableId), eq(tables.workspaceId, workspaceId)))
      .limit(1);

    return table ?? null;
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
  OrderStatus,
  OrderType,
  CreateOrderInput,
  CreateOrderProps,
  CreateOrderResponse,
  GetOrdersFilters,
  GetOrdersProps,
  GetOrdersResponse,
  GetOrderByIdProps,
  GetOrderByIdResponse,
  OrderLineItemWithModifiers,
  OrderCheckWithLines,
  OrderAggregate,
  PlaceOrderProps,
  PlaceOrderResponse,
  CancelOrderProps,
  CancelOrderResponse,
  UpdateOrderInfoInput,
  UpdateOrderInfoProps,
  UpdateOrderInfoResponse,
  CompleteOrderProps,
};
export {
  createOrderSchema,
  createOrderResponseSchema,
  getOrdersFiltersSchema,
  getOrdersResponseSchema,
  getOrderLineItemSchema,
  getOrderCheckSchema,
  getOrderByIdResponseSchema,
  placeOrderResponseSchema,
  cancelOrderResponseSchema,
  updateOrderInfoSchema,
  updateOrderInfoResponseSchema,
  OrdersService,
};
