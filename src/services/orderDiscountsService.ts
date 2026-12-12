import { z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { orders, selectOrderSchema } from "../db/schemas/orders";
import { checks } from "../db/schemas/checks";
import {
  orderDiscounts,
  selectOrderDiscountSchema,
} from "../db/schemas/orderDiscounts";
import { workspaces } from "../db/schemas/workspaces";
import { orderDiscountActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { recalculateOrderTotals } from "./orders/recalculateOrderTotals";
import { ActivityLogger } from "./activityLoggerService";
import { EventLogger } from "./eventLoggerService";
import { UsersService } from "./usersService";

const addDiscountSchema = z.object({
  version: z.number().int().min(1),
  // Exactly one scope: order-level when omitted, check-level when present
  // (the db check constraint enforces the invariant; the service rejects
  // the impossible "both" case via the schema below).
  checkId: z.uuid().optional(),
  type: z.enum(["percent", "amount"]),
  // percent: basis points 1..10000 (100%); amount: minor units > 0.
  value: z.number().int().min(1),
  reason: z.string().min(1).max(255),
}).refine(
  (discount) => discount.type !== "percent" || discount.value <= 10000,
  { message: "a percent discount is at most 10000 basis points (100%)" },
);

type AddDiscountInput = z.infer<typeof addDiscountSchema>;

type AddDiscountProps = AddDiscountInput & {
  orderId: string;
  workspaceId: string;
  userId: string;
};

const addDiscountResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  discount: selectOrderDiscountSchema.nullable(),
});

type AddDiscountResponse = z.infer<typeof addDiscountResponseSchema>;

/**
 * Order and check discounts (docs/plan/04-orders.md): permission-gated at
 * the route (`order:discount:apply`), reason-mandatory, approver-attributed
 * (the session user), and capped at the scope's payable subtotal by the
 * totals engine. Append-only — no update, no delete. Order-level discounts
 * apply to the order snapshot; check-level to their own check.
 */
class OrderDiscountsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Adds a discount to the order or to one of its open checks. The order
   * must be non-terminal. Returns null when the order (or the named
   * check) does not exist in this workspace.
   */
  async addDiscount(props: AddDiscountProps): Promise<AddDiscountResponse> {
    const [existing] = await this.db
      .select()
      .from(orders)
      .where(
        and(eq(orders.id, props.orderId), eq(orders.workspaceId, props.workspaceId)),
      )
      .limit(1);

    if (!existing) {
      return { order: null, discount: null };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot take discounts`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    if (props.type === "percent" && props.value > 10000) {
      throw new ConflictError(
        "a percent discount is at most 10000 basis points (100%)",
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null, discount: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const result: {
      order: typeof orders.$inferSelect;
      discount: typeof orderDiscounts.$inferSelect;
      event: Awaited<ReturnType<EventLogger["record"]>>;
    } | null = await this.db.transaction(async (tx) => {
        if (props.checkId) {
          const [check] = await tx
            .select()
            .from(checks)
            .where(
              and(
                eq(checks.id, props.checkId),
                eq(checks.orderId, existing.id),
              ),
            )
            .limit(1);

          if (!check) {
            return null;
          }

          if (check.status !== "open") {
            throw new ConflictError(
              `a ${check.status} check cannot take a discount; only an open one can`,
            );
          }
        }

        const [discount] = await tx
          .insert(orderDiscounts)
          .values({
            orderId: props.checkId ? null : existing.id,
            checkId: props.checkId ?? null,
            type: props.type,
            value: props.value,
            reason: props.reason,
            approvedByUserId: props.userId,
          })
          .returning();

        if (!discount) {
          throw new InternalError("discount insert returned no row");
        }

        const { order } = await recalculateOrderTotals(
          tx,
          existing.id,
          existing.version + 1,
        );

        await new ActivityLogger(tx).recordChange(orderDiscountActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: discount.id,
          after: discount,
          summary: `${actorLabel} applied a ${discount.type} discount (${discount.value}) on order #${existing.orderNumber}: ${discount.reason}`,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "order.discount.applied",
          payload: {
            orderId: existing.id,
            discountId: discount.id,
            ...(props.checkId ? { checkId: props.checkId } : {}),
          },
          actorUserId: props.userId,
        });

        return { order, discount, event };
      },
    );

    if (!result) {
      return { order: null, discount: null };
    }

    dispatchDomainEvent(result.event);

    return { order: result.order, discount: result.discount };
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
  AddDiscountInput,
  AddDiscountProps,
  AddDiscountResponse,
};
export {
  addDiscountSchema,
  addDiscountResponseSchema,
  OrderDiscountsService,
};
