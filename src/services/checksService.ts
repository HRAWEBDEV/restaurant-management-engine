import { z } from "@hono/zod-openapi";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { orders, selectOrderSchema } from "../db/schemas/orders";
import { checks, selectCheckSchema } from "../db/schemas/checks";
import { checkLineItems } from "../db/schemas/checkLineItems";
import { orderLineItems } from "../db/schemas/orderLineItems";
import { workspaces } from "../db/schemas/workspaces";
import { checkActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { recalculateOrderTotals } from "./orders/recalculateOrderTotals";
import { ActivityLogger } from "./activityLoggerService";
import { EventLogger } from "./eventLoggerService";
import { UsersService } from "./usersService";

const createCheckSchema = z.object({
  version: z.number().int().min(1),
  name: z.string().min(1).max(100).optional(),
});

type CreateCheckInput = z.infer<typeof createCheckSchema>;

type CreateCheckProps = CreateCheckInput & {
  orderId: string;
  workspaceId: string;
  userId: string;
};

const createCheckResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  check: selectCheckSchema.nullable(),
});

type CreateCheckResponse = z.infer<typeof createCheckResponseSchema>;

const splitCheckSchema = z.object({
  version: z.number().int().min(1),
  lineItemIds: z.array(z.uuid()).min(1),
  name: z.string().min(1).max(100).optional(),
});

type SplitCheckInput = z.infer<typeof splitCheckSchema>;

type SplitCheckProps = SplitCheckInput & {
  orderId: string;
  checkId: string;
  workspaceId: string;
  userId: string;
};

const splitCheckResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  check: selectCheckSchema.nullable(),
});

type SplitCheckResponse = z.infer<typeof splitCheckResponseSchema>;

const mergeCheckSchema = z.object({
  version: z.number().int().min(1),
  otherCheckId: z.uuid(),
});

type MergeCheckInput = z.infer<typeof mergeCheckSchema>;

type MergeCheckProps = MergeCheckInput & {
  orderId: string;
  checkId: string;
  workspaceId: string;
  userId: string;
};

const mergeCheckResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  check: selectCheckSchema.nullable(),
});

type MergeCheckResponse = z.infer<typeof mergeCheckResponseSchema>;

const transferLineItemSchema = z.object({
  version: z.number().int().min(1),
  targetOrderId: z.uuid(),
});

type TransferLineItemInput = z.infer<typeof transferLineItemSchema>;

type TransferLineItemProps = TransferLineItemInput & {
  orderId: string;
  lineItemId: string;
  workspaceId: string;
  userId: string;
};

const transferLineItemResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  targetOrder: selectOrderSchema.nullable(),
});

type TransferLineItemResponse = z.infer<typeof transferLineItemResponseSchema>;

/**
 * Check management (docs/plan/04-orders.md): the bill, splittable. Items
 * start on the order's default "Check 1"; splits move `check_line_items`
 * rows onto a new check; a merge folds one open check into another (the
 * folded check voids — an empty, settled-by-folding state); a transfer
 * moves a line item to another order of the workspace entirely. Every
 * operation recomputes the order's and every check's totals through
 * `recalculateOrderTotals` and bumps the order version.
 */
class ChecksService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Creates an additional open check on a non-terminal order. The name
   * defaults to "Check N" (N = the order's check count + 1); a
   * client-supplied name colliding with an existing one is a conflict.
   *
   * Returns null when the order does not exist in this workspace.
   */
  async createCheck(props: CreateCheckProps): Promise<CreateCheckResponse> {
    const [existing] = await this.getOrderRow(props.orderId, props.workspaceId);

    if (!existing) {
      return { order: null, check: null };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot take new checks`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null, check: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { order, check, event } = await this.db.transaction(async (tx) => {
        const [countRow] = await tx
          .select({ count: sql<number>`count(*)` })
          .from(checks)
          .where(eq(checks.orderId, props.orderId));

        const name = props.name ?? `Check ${Number(countRow?.count ?? 0) + 1}`;

        const [check] = await tx
          .insert(checks)
          .values({
            orderId: props.orderId,
            name,
            status: "open",
          })
          .returning();

        if (!check) {
          throw new InternalError("check insert returned no row");
        }

        const { order } = await recalculateOrderTotals(
          tx,
          props.orderId,
          existing.version + 1,
        );

        await new ActivityLogger(tx).recordChange(checkActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: check.id,
          after: check,
          summary: `${actorLabel} created check "${check.name}" on order #${existing.orderNumber}`,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "order.check.created",
          payload: { orderId: props.orderId, checkId: check.id },
          actorUserId: props.userId,
        });

        return { order, check, event };
      });

      dispatchDomainEvent(event);

      return { order, check };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("a check with that name already exists on the order");
      }

      throw error;
    }
  }

  /**
   * Splits a check: moves the named line items (currently assigned to the
   * source check) onto a new open check. The source check must be open;
   * every named line must be assigned to it. The source is left open even
   * when emptied (the POS can void it, or merge it back later).
   *
   * Returns null when the order or source check does not exist in this
   * workspace.
   */
  async splitCheck(props: SplitCheckProps): Promise<SplitCheckResponse> {
    const [existing] = await this.getOrderRow(props.orderId, props.workspaceId);

    if (!existing) {
      return { order: null, check: null };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot split checks`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null, check: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const lineItemIds = [...new Set(props.lineItemIds)];

    try {
      const result: {
        order: typeof orders.$inferSelect;
        check: typeof checks.$inferSelect;
        event: Awaited<ReturnType<EventLogger["record"]>>;
      } | null = await this.db.transaction(async (tx) => {
        const [source] = await tx
          .select()
          .from(checks)
          .where(
            and(
              eq(checks.id, props.checkId),
              eq(checks.orderId, props.orderId),
            ),
          )
          .limit(1);

        if (!source) {
          return null;
        }

        if (source.status !== "open") {
          throw new ConflictError(
            `a ${source.status} check cannot be split; only an open one can`,
          );
        }

        const assignments = await tx
          .select()
          .from(checkLineItems)
          .where(
            and(
              eq(checkLineItems.checkId, source.id),
              inArray(checkLineItems.lineItemId, lineItemIds),
            ),
          );

        if (assignments.length !== lineItemIds.length) {
          throw new ConflictError(
            "every moved line item must currently be on the source check",
          );
        }

        const [countRow] = await tx
          .select({ count: sql<number>`count(*)` })
          .from(checks)
          .where(eq(checks.orderId, props.orderId));

        const name = props.name ?? `Check ${Number(countRow?.count ?? 0) + 1}`;

        const [check] = await tx
          .insert(checks)
          .values({
            orderId: props.orderId,
            name,
            status: "open",
          })
          .returning();

        if (!check) {
          throw new InternalError("split check insert returned no row");
        }

        await tx
          .update(checkLineItems)
          .set({ checkId: check.id })
          .where(
            inArray(
              checkLineItems.id,
              assignments.map((assignment) => assignment.id),
            ),
          );

        const { order } = await recalculateOrderTotals(
          tx,
          props.orderId,
          existing.version + 1,
        );

        await new ActivityLogger(tx).recordChange(checkActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: check.id,
          after: check,
          summary: `${actorLabel} split ${assignments.length} item(s) from check "${source.name}" into "${check.name}" on order #${existing.orderNumber}`,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "order.check.split",
          payload: {
            orderId: props.orderId,
            checkId: check.id,
            sourceCheckId: source.id,
          },
          actorUserId: props.userId,
        });

        return { order, check, event };
      });

      if (!result) {
        return { order: null, check: null };
      }

      dispatchDomainEvent(result.event);

      return { order: result.order, check: result.check };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("a check with that name already exists on the order");
      }

      throw error;
    }
  }

  /**
   * Merges `otherCheckId` into `checkId`: the other check's line items
   * move onto the target and the folded check voids (empty, settled by
   * folding — the completion guard counts it). Both checks must be open
   * and distinct.
   *
   * Returns null when the order or target check does not exist in this
   * workspace.
   */
  async mergeCheck(props: MergeCheckProps): Promise<MergeCheckResponse> {
    const [existing] = await this.getOrderRow(props.orderId, props.workspaceId);

    if (!existing) {
      return { order: null, check: null };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot merge checks`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    if (props.checkId === props.otherCheckId) {
      throw new ConflictError("a check cannot be merged into itself");
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null, check: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const result: {
      order: typeof orders.$inferSelect;
      check: typeof checks.$inferSelect;
      event: Awaited<ReturnType<EventLogger["record"]>>;
    } | null = await this.db.transaction(async (tx) => {
      const [target, other] = await Promise.all([
        tx
          .select()
          .from(checks)
          .where(
            and(eq(checks.id, props.checkId), eq(checks.orderId, props.orderId)),
          )
          .limit(1),
        tx
          .select()
          .from(checks)
          .where(
            and(
              eq(checks.id, props.otherCheckId),
              eq(checks.orderId, props.orderId),
            ),
          )
          .limit(1),
      ]);

      const targetRow = target[0];
      const otherRow = other[0];

      if (!targetRow) {
        return null;
      }

      if (!otherRow) {
        return null;
      }

      if (targetRow.status !== "open" || otherRow.status !== "open") {
        throw new ConflictError(
          "only open checks can be merged (both sides)",
        );
      }

      await tx
        .update(checkLineItems)
        .set({ checkId: targetRow.id })
        .where(eq(checkLineItems.checkId, otherRow.id));

      const [folded] = await tx
        .update(checks)
        .set({ status: "voided" })
        .where(eq(checks.id, otherRow.id))
        .returning();

      if (!folded) {
        throw new InternalError("check merge returned no folded row");
      }

      const { order } = await recalculateOrderTotals(
        tx,
        props.orderId,
        existing.version + 1,
      );

      await new ActivityLogger(tx).recordChange(checkActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "updated",
        entityId: otherRow.id,
        before: otherRow,
        after: folded,
        summary: `${actorLabel} folded check "${otherRow.name}" into "${targetRow.name}" on order #${existing.orderNumber}`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "order.check.merged",
        payload: {
          orderId: props.orderId,
          checkId: targetRow.id,
          mergedCheckId: otherRow.id,
        },
        actorUserId: props.userId,
      });

      return { order, check: targetRow, event };
    });

    if (!result) {
      return { order: null, check: null };
    }

    dispatchDomainEvent(result.event);

    return { order: result.order, check: result.check };
  }

  /**
   * Transfers a line item to another order of the workspace: the line's
   * `order_id` repoints, its course assignment drops (courses are
   * per-order), and its check assignment moves to the target's first open
   * check. Both orders must be non-terminal and distinct; the line must
   * still be payable (placed/fired). Both orders' versions bump and both
   * totals recompute.
   *
   * Returns null when either order (or the line) does not exist in this
   * workspace.
   */
  async transferLineItem(
    props: TransferLineItemProps,
  ): Promise<TransferLineItemResponse> {
    const [existing] = await this.getOrderRow(props.orderId, props.workspaceId);

    if (!existing) {
      return { order: null, targetOrder: null };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot transfer items`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    if (props.targetOrderId === existing.id) {
      throw new ConflictError("a line cannot transfer to its own order");
    }

    const [target] = await this.getOrderRow(
      props.targetOrderId,
      props.workspaceId,
    );

    if (!target) {
      throw new ConflictError(
        "the target order must exist in this workspace",
      );
    }

    if (
      target.status === "completed" ||
      target.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${target.status}" cannot receive transferred items`,
      );
    }

    const [lineItem] = await this.db
      .select()
      .from(orderLineItems)
      .where(
        and(
          eq(orderLineItems.id, props.lineItemId),
          eq(orderLineItems.orderId, existing.id),
        ),
      )
      .limit(1);

    if (!lineItem) {
      return { order: null, targetOrder: null };
    }

    if (lineItem.status === "voided" || lineItem.status === "comped") {
      throw new ConflictError(
        `a ${lineItem.status} line item cannot transfer`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null, targetOrder: null };
    }

    const { order, targetOrder, event } = await this.db.transaction(
      async (tx) => {
        if (!organizationId) {
          throw new InternalError("workspace vanished before the transfer");
        }

        const [targetOpenCheck] = await tx
          .select()
          .from(checks)
          .where(
            and(eq(checks.orderId, target.id), eq(checks.status, "open")),
          )
          .orderBy(asc(checks.createdAt))
          .limit(1);

        if (!targetOpenCheck) {
          throw new ConflictError(
            "the target order has no open check to receive the item",
          );
        }

        await tx
          .update(orderLineItems)
          .set({ orderId: target.id, courseId: null })
          .where(eq(orderLineItems.id, lineItem.id));

        await tx
          .update(checkLineItems)
          .set({ checkId: targetOpenCheck.id })
          .where(eq(checkLineItems.lineItemId, lineItem.id));

        const { order: sourceRecalculated } = await recalculateOrderTotals(
          tx,
          existing.id,
          existing.version + 1,
        );

        const { order: targetRecalculated } = await recalculateOrderTotals(
          tx,
          target.id,
          target.version + 1,
        );

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "order.item.edited",
          payload: {
            orderId: existing.id,
            lineItemId: lineItem.id,
            targetOrderId: target.id,
          },
          actorUserId: props.userId,
        });

        return {
          order: sourceRecalculated,
          targetOrder: targetRecalculated,
          event,
        };
      },
    );

    dispatchDomainEvent(event);

    return { order, targetOrder };
  }

  private async getOrderRow(orderId: string, workspaceId: string) {
    return this.db
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.workspaceId, workspaceId)))
      .limit(1);
  }

  private async getWorkspaceOrganizationId(workspaceId: string) {
    const [workspace] = await this.db
      .select({ organizationId: workspaces.organizationId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    return workspace?.organizationId ?? null;
  }

  private async getActorLabel(userId: string) {
    const { user: actor } = await new UsersService(this.db).getUserById({
      id: userId,
    });

    return actor?.name ?? "unknown user";
  }
}

export type {
  CreateCheckInput,
  CreateCheckProps,
  CreateCheckResponse,
  SplitCheckInput,
  SplitCheckProps,
  SplitCheckResponse,
  MergeCheckInput,
  MergeCheckProps,
  MergeCheckResponse,
  TransferLineItemInput,
  TransferLineItemProps,
  TransferLineItemResponse,
};
export {
  createCheckSchema,
  createCheckResponseSchema,
  splitCheckSchema,
  splitCheckResponseSchema,
  mergeCheckSchema,
  mergeCheckResponseSchema,
  transferLineItemSchema,
  transferLineItemResponseSchema,
  ChecksService,
};
