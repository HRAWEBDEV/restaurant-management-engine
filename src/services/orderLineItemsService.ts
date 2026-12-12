import { z } from "@hono/zod-openapi";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  orders,
  selectOrderSchema,
} from "../db/schemas/orders";
import {
  orderLineItems,
  selectOrderLineItemSchema,
} from "../db/schemas/orderLineItems";
import {
  orderLineItemModifiers,
} from "../db/schemas/orderLineItemModifiers";
import {
  checkLineItems,
} from "../db/schemas/checkLineItems";
import { checks } from "../db/schemas/checks";
import { menuItems } from "../db/schemas/menuItems";
import { itemVariants } from "../db/schemas/itemVariants";
import { modifiers } from "../db/schemas/modifiers";
import { modifierGroups } from "../db/schemas/modifierGroups";
import { itemModifierGroups } from "../db/schemas/itemModifierGroups";
import { availabilityWindows } from "../db/schemas/availabilityWindows";
import { taxClasses } from "../db/schemas/taxClasses";
import { workspaces } from "../db/schemas/workspaces";
import { courses } from "../db/schemas/courses";
import { orderLineItemActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { resolveItemPrice } from "./catalog/resolveItemPrice";
import {
  resolveItemAvailability,
  toZonedNow,
} from "./catalog/itemAvailability";
import { recalculateOrderTotals } from "./orders/recalculateOrderTotals";
import { ActivityLogger } from "./activityLoggerService";
import { EventLogger } from "./eventLoggerService";
import { UsersService } from "./usersService";

const addLineItemsSchema = z.object({
  version: z.number().int().min(1),
  items: z
    .array(
      z.object({
        menuItemId: z.uuid(),
        variantId: z.uuid().nullish(),
        modifierIds: z.array(z.uuid()).nullish(),
        quantity: z.number().int().min(1).max(999),
        seatNumber: z.number().int().min(1).nullish(),
        note: z.string().max(500).nullish(),
        courseId: z.uuid().nullish(),
      }),
    )
    .min(1),
});

type AddLineItemsInput = z.infer<typeof addLineItemsSchema>;

type AddLineItemsProps = AddLineItemsInput & {
  orderId: string;
  workspaceId: string;
  userId: string;
};

const addLineItemsResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  lineItems: z.array(selectOrderLineItemSchema),
});

type AddLineItemsResponse = z.infer<typeof addLineItemsResponseSchema>;

const editLineItemSchema = z.object({
  version: z.number().int().min(1),
  quantity: z.number().int().min(1).max(999).optional(),
  seatNumber: z.number().int().min(1).nullish(),
  note: z.string().max(500).nullish(),
});

type EditLineItemInput = z.infer<typeof editLineItemSchema>;

type EditLineItemProps = EditLineItemInput & {
  orderId: string;
  lineItemId: string;
  workspaceId: string;
  userId: string;
};

const editLineItemResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  lineItem: selectOrderLineItemSchema.nullable(),
});

type EditLineItemResponse = z.infer<typeof editLineItemResponseSchema>;

type RemoveLineItemProps = {
  orderId: string;
  lineItemId: string;
  workspaceId: string;
  userId: string;
  version: number;
};

const removeLineItemResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
});

type RemoveLineItemResponse = z.infer<typeof removeLineItemResponseSchema>;

const voidLineItemSchema = z.object({
  version: z.number().int().min(1),
  reason: z.string().min(1).max(255),
});

type VoidLineItemInput = z.infer<typeof voidLineItemSchema>;

type VoidLineItemProps = VoidLineItemInput & {
  orderId: string;
  lineItemId: string;
  workspaceId: string;
  userId: string;
};

const voidLineItemResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  lineItem: selectOrderLineItemSchema.nullable(),
});

type VoidLineItemResponse = z.infer<typeof voidLineItemResponseSchema>;

type CompLineItemProps = VoidLineItemProps;

/**
 * The order write-path for line items: add (with server-side price
 * resolution and mandatory snapshots), pre-fire edit, pre-fire removal,
 * and the permission-gated corrections — void and comp (reason + actor,
 * never a delete). Every mutation recomputes the order's and every
 * check's totals through `recalculateOrderTotals` on the same
 * transaction, bumps the order version, and emits its `order.item.*`
 * event post-commit.
 */
class OrderLineItemsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Adds line items to a draft/open/in-progress order. The client sends
   * selections only — the price is resolved server-side from the catalog
   * (resolveItemPrice) and snapshotted with the item/variant names and the
   * tax rate, so later catalog edits never mutate the order. Each menu
   * item must be an active, in-window, un-86'd item of the workspace; each
   * variant must belong to its item (the item's default variant is used
   * when none is named); each modifier must belong to a group attached to
   * the item. Items land on the order's first open check.
   *
   * Per-item validation failures raise `ConflictError`; the whole batch is
   * atomic. Returns null when the order does not exist in this workspace.
   */
  async addLineItems(props: AddLineItemsProps): Promise<AddLineItemsResponse> {
    const { order: existing } = await this.getOrderRow(
      props.orderId,
      props.workspaceId,
    );

    if (!existing) {
      return { order: null, lineItems: [] };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot take new items`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    const workspace = await this.getWorkspace(props.workspaceId);

    if (!workspace) {
      return { order: null, lineItems: [] };
    }

    const now = new Date();
    const zoned = toZonedNow(now, workspace.timezone);

    // Batch-load every referenced catalog row once for the whole batch.
    const requestedItemIds = [
      ...new Set(props.items.map((item) => item.menuItemId)),
    ];
    const requestedVariantIds = props.items
      .map((item) => item.variantId)
      .filter((id): id is string => typeof id === "string");
    const requestedModifierIds = [
      ...new Set(
        props.items.flatMap((item) => item.modifierIds ?? []),
      ),
    ];

    const [itemRows, variantRows, defaultVariantRows, modifierRows, taxClassRows, windowRows] =
      await Promise.all([
        this.db
          .select()
          .from(menuItems)
          .where(
            and(
              eq(menuItems.workspaceId, props.workspaceId),
              inArray(menuItems.id, requestedItemIds),
            ),
          ),
        requestedVariantIds.length > 0
          ? this.db
              .select()
              .from(itemVariants)
              .where(inArray(itemVariants.id, requestedVariantIds))
          : Promise.resolve([]),
        // Default variants of the requested items (used when an item is
        // ordered without naming a variant).
        this.db
          .select()
          .from(itemVariants)
          .where(
            and(
              inArray(itemVariants.menuItemId, requestedItemIds),
              eq(itemVariants.isDefault, true),
            ),
          ),
        requestedModifierIds.length > 0
          ? this.db
              .select({ modifier: modifiers })
              .from(modifiers)
              .innerJoin(
                modifierGroups,
                eq(modifierGroups.id, modifiers.modifierGroupId),
              )
              .where(
                and(
                  eq(modifierGroups.workspaceId, props.workspaceId),
                  inArray(modifiers.id, requestedModifierIds),
                ),
              )
          : Promise.resolve([]),
        this.db
          .select()
          .from(taxClasses)
          .where(eq(taxClasses.workspaceId, props.workspaceId)),
        this.db
          .select()
          .from(availabilityWindows)
          .where(
            inArray(availabilityWindows.menuItemId, requestedItemIds),
          ),
      ]);

    const itemsById = new Map(itemRows.map((item) => [item.id, item]));
    const variantsById = new Map(variantRows.map((variant) => [variant.id, variant]));
    const modifiersById = new Map(
      modifierRows.map((row) => [row.modifier.id, row.modifier]),
    );
    const taxClassesById = new Map(
      taxClassRows.map((taxClass) => [taxClass.id, taxClass]),
    );
    const defaultTaxClass = taxClassRows.find((taxClass) => taxClass.isDefault);
    const windowsByItem = new Map<string, typeof windowRows>();
    for (const window of windowRows) {
      const bucket = windowsByItem.get(window.menuItemId);
      if (bucket) {
        bucket.push(window);
      } else {
        windowsByItem.set(window.menuItemId, [window]);
      }
    }

    // The groups attached to each requested item, for modifier validation.
    const attachmentRows = await this.db
      .select()
      .from(itemModifierGroups)
      .where(inArray(itemModifierGroups.menuItemId, requestedItemIds));
    const attachedGroupIdsByItem = new Map<string, Set<string>>();
    for (const attachment of attachmentRows) {
      const bucket = attachedGroupIdsByItem.get(attachment.menuItemId);
      if (bucket) {
        bucket.add(attachment.modifierGroupId);
      } else {
        attachedGroupIdsByItem.set(
          attachment.menuItemId,
          new Set([attachment.modifierGroupId]),
        );
      }
    }

    const organizationId = workspace.organizationId;

    const { order, lineItems, events } = await this.db.transaction(
      async (tx) => {
        // The default check: the order's first open check. A fully settled
        // (paid/voided) check set means there is nowhere to put new items.
        const [openCheck] = await tx
          .select()
          .from(checks)
          .where(
            and(
              eq(checks.orderId, existing.id),
              eq(checks.status, "open"),
            ),
          )
          .orderBy(asc(checks.createdAt))
          .limit(1);

        if (!openCheck) {
          throw new ConflictError(
            "the order has no open check to place items on",
          );
        }

        // The course context: items may name an unfired course of the
        // order; fired courses are closed (add to the next courseless
        // batch instead).
        const courseIds = [
          ...new Set(
            props.items
              .map((item) => item.courseId)
              .filter((id): id is string => typeof id === "string"),
          ),
        ];
        const courseRows =
          courseIds.length > 0
            ? await tx
                .select()
                .from(courses)
                .where(
                  and(
                    eq(courses.orderId, existing.id),
                    inArray(courses.id, courseIds),
                  ),
                )
            : [];
        const coursesById = new Map(courseRows.map((course) => [course.id, course]));

        const inserted: (typeof orderLineItems.$inferSelect)[] = [];
        const events: Awaited<ReturnType<EventLogger["record"]>>[] = [];

        for (const requested of props.items) {
          const item = itemsById.get(requested.menuItemId);

          if (!item || !item.isActive) {
            throw new ConflictError(
              "every item must be an active menu item of this workspace",
            );
          }

          const available = resolveItemAvailability({
            item,
            windows: windowsByItem.get(item.id) ?? [],
            zoned,
            now,
          });

          if (!available) {
            throw new ConflictError(
              `menu item "${item.name}" is not orderable right now (sold out or outside its availability)`,
            );
          }

          let variant: typeof itemVariants.$inferSelect | null = null;

          if (requested.variantId) {
            const named = variantsById.get(requested.variantId);

            if (!named || named.menuItemId !== item.id) {
              throw new ConflictError(
                `variant does not belong to menu item "${item.name}"`,
              );
            }

            variant = named;
          } else {
            variant =
              defaultVariantRows.find(
                (candidate) => candidate.menuItemId === item.id,
              ) ?? null;
          }

          const modifierSelections: (typeof modifiers.$inferSelect)[] = [];
          for (const modifierId of new Set(requested.modifierIds ?? [])) {
            const modifier = modifiersById.get(modifierId);

            if (!modifier) {
              throw new ConflictError(
                "every modifier must exist in this workspace",
              );
            }

            const attached = attachedGroupIdsByItem
              .get(item.id)
              ?.has(modifier.modifierGroupId);

            if (!attached) {
              throw new ConflictError(
                `modifier "${modifier.name}" is not attached to menu item "${item.name}"`,
              );
            }

            modifierSelections.push(modifier);
          }

          if (requested.courseId) {
            const course = coursesById.get(requested.courseId);

            if (!course) {
              throw new ConflictError(
                "every course must belong to this order",
              );
            }

            if (course.firedAt !== null) {
              throw new ConflictError(
                `course "${course.name}" already fired; new items fire with the next course`,
              );
            }
          }

          const taxClass = item.taxClassId
            ? (taxClassesById.get(item.taxClassId) ?? defaultTaxClass)
            : defaultTaxClass;
          const taxRate = taxClass?.rate ?? 0;

          const unitPrice = resolveItemPrice(
            { basePrice: item.basePrice },
            variant,
            modifierSelections,
          );

          const [lineItem] = await tx
            .insert(orderLineItems)
            .values({
              orderId: existing.id,
              menuItemId: item.id,
              itemName: item.name,
              variantName: variant?.name ?? null,
              unitPrice,
              taxRate,
              quantity: requested.quantity,
              status: "placed",
              courseId: requested.courseId ?? null,
              seatNumber: requested.seatNumber ?? null,
              note: requested.note ?? null,
            })
            .returning();

          if (!lineItem) {
            throw new InternalError("line item insert returned no row");
          }

          if (modifierSelections.length > 0) {
            await tx.insert(orderLineItemModifiers).values(
              modifierSelections.map((modifier) => ({
                lineItemId: lineItem.id,
                modifierId: modifier.id,
                name: modifier.name,
                priceDelta: modifier.priceDelta,
              })),
            );
          }

          await tx.insert(checkLineItems).values({
            checkId: openCheck.id,
            lineItemId: lineItem.id,
          });

          inserted.push(lineItem);

          const event = await new EventLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            type: "order.item.added",
            payload: { orderId: existing.id, lineItemId: lineItem.id },
            actorUserId: props.userId,
          });

          events.push(event);
        }

        const { order } = await recalculateOrderTotals(
          tx,
          existing.id,
          existing.version + 1,
        );

        return { order, lineItems: inserted, events };
      },
    );

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { order, lineItems };
  }

  /**
   * Edits a line item before it fires: quantity, seat number, and/or note.
   * A fired/voided/comped line is frozen — quantity moves are corrections
   * (void + re-add), not edits.
   *
   * Returns null when the order does not exist in this workspace; a line
   * of another order is indistinguishable from a missing one.
   */
  async editLineItem(props: EditLineItemProps): Promise<EditLineItemResponse> {
    const { order: existing, lineItem } = await this.getOrderWithLine(
      props.orderId,
      props.lineItemId,
      props.workspaceId,
    );

    if (!existing || !lineItem) {
      return { order: null, lineItem: null };
    }

    if (lineItem.status !== "placed") {
      throw new ConflictError(
        `a ${lineItem.status} line item cannot be edited; only a pre-fire (placed) one can`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    const quantity = props.quantity ?? lineItem.quantity;
    const seatNumber =
      props.seatNumber === undefined ? lineItem.seatNumber : props.seatNumber;
    const note = props.note === undefined ? lineItem.note : props.note;

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null, lineItem: null };
    }

    const { order, updated, event } = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(orderLineItems)
        .set({ quantity, seatNumber, note })
        .where(eq(orderLineItems.id, lineItem.id))
        .returning();

      if (!updated) {
        throw new InternalError("line item edit returned no row");
      }

      const { order } = await recalculateOrderTotals(
        tx,
        existing.id,
        existing.version + 1,
      );

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "order.item.edited",
        payload: { orderId: existing.id, lineItemId: lineItem.id },
        actorUserId: props.userId,
      });

      return { order, updated, event };
    });

    dispatchDomainEvent(event);

    return { order, lineItem: updated };
  }

  /**
   * Removes a pre-fire line item (a hard delete — the row never fired, so
   * there is nothing to keep). A fired line must be voided instead;
   * voided/comped lines are frozen.
   *
   * Returns null when the order does not exist in this workspace.
   */
  async removeLineItem(
    props: RemoveLineItemProps,
  ): Promise<RemoveLineItemResponse> {
    const { order: existing, lineItem } = await this.getOrderWithLine(
      props.orderId,
      props.lineItemId,
      props.workspaceId,
    );

    if (!existing || !lineItem) {
      return { order: null };
    }

    if (lineItem.status !== "placed") {
      throw new ConflictError(
        `a ${lineItem.status} line item cannot be removed; fired items are voided, not deleted`,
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
      return { order: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { order, event } = await this.db.transaction(async (tx) => {
      await tx
        .delete(orderLineItems)
        .where(eq(orderLineItems.id, lineItem.id));

      const { order } = await recalculateOrderTotals(
        tx,
        existing.id,
        existing.version + 1,
      );

      await new ActivityLogger(tx).recordChange(orderLineItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "removed",
        entityId: lineItem.id,
        before: lineItem,
        summary: `${actorLabel} removed "${lineItem.itemName}" (x${lineItem.quantity}) from order #${existing.orderNumber}`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "order.item.removed",
        payload: { orderId: existing.id, lineItemId: lineItem.id },
        actorUserId: props.userId,
      });

      return { order, event };
    });

    dispatchDomainEvent(event);

    return { order };
  }

  /**
   * Voids a line item with a mandatory reason: the row stays, status flips
   * to `voided`, the actor is recorded. Works pre- and post-fire (a fired
   * void is the kitchen-waste path). Contributes nothing to totals.
   *
   * Returns null when the order does not exist in this workspace.
   */
  async voidLineItem(props: VoidLineItemProps): Promise<VoidLineItemResponse> {
    return this.correctLineItem(props, "voided");
  }

  /**
   * Comps a line item with a mandatory reason: the kitchen made it, the
   * guest does not pay. Permission-gated at the route (organization-level
   * grant); the actor is recorded on the row and in the audit trail.
   *
   * Returns null when the order does not exist in this workspace.
   */
  async compLineItem(props: CompLineItemProps): Promise<VoidLineItemResponse> {
    return this.correctLineItem(props, "comped");
  }

  /**
   * The shared void/comp path: both are terminal status flips that keep
   * the row, record the reason and the actor, and drop the line from the
   * totals.
   */
  private async correctLineItem(
    props: VoidLineItemProps,
    to: "voided" | "comped",
  ): Promise<VoidLineItemResponse> {
    const { order: existing, lineItem } = await this.getOrderWithLine(
      props.orderId,
      props.lineItemId,
      props.workspaceId,
    );

    if (!existing || !lineItem) {
      return { order: null, lineItem: null };
    }

    if (lineItem.status !== "placed" && lineItem.status !== "fired") {
      throw new ConflictError(
        `a ${lineItem.status} line item cannot be ${to}`,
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
      return { order: null, lineItem: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { order, corrected, event } = await this.db.transaction(async (tx) => {
      const [corrected] = await tx
        .update(orderLineItems)
        .set(
          to === "voided"
            ? {
                status: "voided",
                voidedReason: props.reason,
                voidedByUserId: props.userId,
              }
            : {
                status: "comped",
                compedReason: props.reason,
                compedByUserId: props.userId,
              },
        )
        .where(eq(orderLineItems.id, lineItem.id))
        .returning();

      if (!corrected) {
        throw new InternalError("line item correction returned no row");
      }

      const { order } = await recalculateOrderTotals(
        tx,
        existing.id,
        existing.version + 1,
      );

      await new ActivityLogger(tx).recordChange(orderLineItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: to,
        entityId: lineItem.id,
        before: lineItem,
        after: corrected,
        summary: `${actorLabel} ${to} "${lineItem.itemName}" (x${lineItem.quantity}) on order #${existing.orderNumber}: ${props.reason}`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: to === "voided" ? "order.item.voided" : "order.item.comped",
        payload: { orderId: existing.id, lineItemId: lineItem.id },
        actorUserId: props.userId,
      });

      return { order, corrected, event };
    });

    dispatchDomainEvent(event);

    return { order, lineItem: corrected };
  }

  private async getOrderRow(orderId: string, workspaceId: string) {
    const [order] = await this.db
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.workspaceId, workspaceId)))
      .limit(1);

    return { order: order ?? null };
  }

  private async getOrderWithLine(
    orderId: string,
    lineItemId: string,
    workspaceId: string,
  ) {
    const { order } = await this.getOrderRow(orderId, workspaceId);

    if (!order) {
      return { order: null, lineItem: null };
    }

    const [lineItem] = await this.db
      .select()
      .from(orderLineItems)
      .where(
        and(
          eq(orderLineItems.id, lineItemId),
          eq(orderLineItems.orderId, order.id),
        ),
      )
      .limit(1);

    return { order, lineItem: lineItem ?? null };
  }

  private async getWorkspace(workspaceId: string) {
    const [workspace] = await this.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    return workspace ?? null;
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
  AddLineItemsInput,
  AddLineItemsProps,
  AddLineItemsResponse,
  EditLineItemInput,
  EditLineItemProps,
  EditLineItemResponse,
  RemoveLineItemProps,
  RemoveLineItemResponse,
  VoidLineItemInput,
  VoidLineItemProps,
  VoidLineItemResponse,
  CompLineItemProps,
};
export {
  addLineItemsSchema,
  addLineItemsResponseSchema,
  editLineItemSchema,
  editLineItemResponseSchema,
  removeLineItemResponseSchema,
  voidLineItemSchema,
  voidLineItemResponseSchema,
  OrderLineItemsService,
};
