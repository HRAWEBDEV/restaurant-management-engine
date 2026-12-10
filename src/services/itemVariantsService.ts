import { z } from "@hono/zod-openapi";
import { and, asc, eq, max, ne } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  itemVariants,
  selectItemVariantSchema,
} from "../db/schemas/itemVariants";
import { menuItems } from "../db/schemas/menuItems";
import { workspaces } from "../db/schemas/workspaces";
import { itemVariantActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const createItemVariantSchema = z.object({
  name: z.string().min(1).max(100),
  // Signed integer minor units applied additively on top of the item's base
  // price at resolution time — negative deltas are legal; the resolved price
  // is clamped to >= 0 there, never here.
  priceDelta: z.number().int().openapi({ example: 200 }),
  isDefault: z.boolean().optional(),
});

type CreateItemVariantInput = z.infer<typeof createItemVariantSchema>;

type CreateItemVariantProps = CreateItemVariantInput & {
  itemId: string;
  workspaceId: string;
  userId: string;
};

const createItemVariantResponseSchema = z.object({
  variant: selectItemVariantSchema.nullable(),
});

type CreateItemVariantResponse = z.infer<typeof createItemVariantResponseSchema>;

const updateItemVariantSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  priceDelta: z.number().int().optional().openapi({ example: 400 }),
  isDefault: z.boolean().optional(),
});

type UpdateItemVariantInput = z.infer<typeof updateItemVariantSchema>;

type UpdateItemVariantProps = UpdateItemVariantInput & {
  itemId: string;
  variantId: string;
  workspaceId: string;
  userId: string;
};

const updateItemVariantResponseSchema = z.object({
  variant: selectItemVariantSchema.nullable(),
});

type UpdateItemVariantResponse = z.infer<
  typeof updateItemVariantResponseSchema
>;

type GetItemVariantsProps = {
  itemId: string;
  workspaceId: string;
};

const getItemVariantsResponseSchema = z.object({
  variants: z.array(selectItemVariantSchema),
});

type GetItemVariantsResponse = z.infer<typeof getItemVariantsResponseSchema>;

type DeleteItemVariantProps = GetItemVariantsProps & {
  variantId: string;
  userId: string;
};

/**
 * Data access service for item variants — the named size/prep variants of a
 * menu item ("Large", "Spicy"), each a signed price delta applied additively
 * on top of the item's base price.
 *
 * Every query is scoped through the parent item's workspace; permissions
 * are enforced by the route layer. The workspace never has more than one
 * default variant per item (partial unique index), and an item that has
 * variants never loses its default: the first variant of an item becomes
 * the default, `isDefault: true` promotes and demotes, unsetting the
 * default on the current default raises `ConflictError`, and deleting the
 * default promotes the oldest remaining variant — mirroring the tax class
 * default machinery. Accepts either the shared db instance or a
 * transaction executor, so the same service can be reused inside
 * `db.transaction(...)` blocks.
 */
class ItemVariantsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every variant of the item, position first (oldest created breaks
   * ties), or null when the item does not exist in this workspace.
   */
  async getItemVariants(
    props: GetItemVariantsProps,
  ): Promise<GetItemVariantsResponse | null> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return null;
    }

    const variants = await this.db
      .select()
      .from(itemVariants)
      .where(eq(itemVariants.menuItemId, props.itemId))
      .orderBy(asc(itemVariants.position), asc(itemVariants.createdAt));

    return { variants };
  }

  /**
   * Creates a variant on the item, appended to the end of its order (max
   * position + 1). The item's first variant is always the default;
   * `isDefault: true` promotes the new variant and demotes the previous
   * default on the same transaction. A name already used by another variant
   * of the item raises `ConflictError`. An `item_variant.created` activity
   * row and a notification-only event row are written on the same
   * transaction.
   *
   * Returns null when the item does not exist in this workspace.
   */
  async createItemVariant(
    props: CreateItemVariantProps,
  ): Promise<CreateItemVariantResponse> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return { variant: null };
    }

    const [existingRow] = await this.db
      .select({ id: itemVariants.id })
      .from(itemVariants)
      .where(eq(itemVariants.menuItemId, props.itemId))
      .limit(1);

    // The first variant of an item is always the default, so ordering
    // "the item without a variant choice" stays deterministic.
    const promote = props.isDefault === true || existingRow === undefined;

    const [maxRow] = await this.db
      .select({ maxPosition: max(itemVariants.position) })
      .from(itemVariants)
      .where(eq(itemVariants.menuItemId, props.itemId));

    const position = (maxRow?.maxPosition ?? -1) + 1;
    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { variant, events } = await this.db.transaction(async (tx) => {
        const events: Array<Awaited<ReturnType<EventLogger["record"]>>> = [];

        if (promote) {
          await tx
            .update(itemVariants)
            .set({ isDefault: false })
            .where(
              and(
                eq(itemVariants.menuItemId, props.itemId),
                eq(itemVariants.isDefault, true),
              ),
            );
        }

        const [variant] = await tx
          .insert(itemVariants)
          .values({
            menuItemId: props.itemId,
            name: props.name,
            priceDelta: props.priceDelta,
            isDefault: promote,
            position,
          })
          .returning();

        if (!variant) {
          throw new InternalError("item variant insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(itemVariantActivity, {
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: variant.id,
          after: variant,
        });

        events.push(
          await new EventLogger(tx).record({
            organizationId: scoped.organizationId,
            workspaceId: props.workspaceId,
            type: "catalog.item_variant.created",
            payload: { itemId: props.itemId, variantId: variant.id },
            actorUserId: props.userId,
          }),
        );

        return { variant, events };
      });

      for (const event of events) {
        dispatchDomainEvent(event);
      }

      return { variant };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "variant name already exists for this menu item",
        );
      }

      throw error;
    }
  }

  /**
   * Updates a variant's name, price delta, and/or default flag scoped to the
   * item's workspace. Setting `isDefault: true` promotes the variant and
   * demotes the previous default on the same transaction; setting
   * `isDefault: false` on the current default raises `ConflictError`
   * (promote another variant instead, so the item never loses its default
   * while variants remain). A no-change request returns the current row
   * without writing an audit row. A name already used by another variant of
   * the item raises `ConflictError`. An `item_variant.updated` activity row
   * with the field-level diff is written on the same transaction.
   *
   * Returns null when the item or the variant does not exist in this scope.
   */
  async updateItemVariant(
    props: UpdateItemVariantProps,
  ): Promise<UpdateItemVariantResponse> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return { variant: null };
    }

    const { variant: existing } = await this.getItemVariantById(props);

    if (!existing) {
      return { variant: null };
    }

    if (props.isDefault === false && existing.isDefault) {
      throw new ConflictError(
        "cannot unset the default variant; set another variant as default instead",
      );
    }

    const values: Partial<typeof itemVariants.$inferInsert> = {};

    if (props.name !== undefined && props.name !== existing.name) {
      values.name = props.name;
    }

    if (
      props.priceDelta !== undefined &&
      props.priceDelta !== existing.priceDelta
    ) {
      values.priceDelta = props.priceDelta;
    }

    const promote = props.isDefault === true && !existing.isDefault;

    if (Object.keys(values).length === 0 && !promote) {
      return { variant: existing };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { variant, events } = await this.db.transaction(async (tx) => {
        const events: Array<Awaited<ReturnType<EventLogger["record"]>>> = [];

        if (promote) {
          await tx
            .update(itemVariants)
            .set({ isDefault: false })
            .where(
              and(
                eq(itemVariants.menuItemId, props.itemId),
                eq(itemVariants.isDefault, true),
                ne(itemVariants.id, props.variantId),
              ),
            );
        }

        const [variant] = await tx
          .update(itemVariants)
          .set({ ...values, ...(promote ? { isDefault: true } : {}) })
          .where(
            and(
              eq(itemVariants.id, props.variantId),
              eq(itemVariants.menuItemId, props.itemId),
            ),
          )
          .returning();

        if (!variant) {
          throw new InternalError("item variant update returned no row");
        }

        await new ActivityLogger(tx).recordChange(itemVariantActivity, {
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: variant.id,
          before: existing,
          after: variant,
        });

        events.push(
          await new EventLogger(tx).record({
            organizationId: scoped.organizationId,
            workspaceId: props.workspaceId,
            type: "catalog.item_variant.updated",
            payload: { itemId: props.itemId, variantId: variant.id },
            actorUserId: props.userId,
          }),
        );

        return { variant, events };
      });

      for (const event of events) {
        dispatchDomainEvent(event);
      }

      return { variant };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "variant name already exists for this menu item",
        );
      }

      throw error;
    }
  }

  /**
   * Hard-deletes a variant (variants carry no archive flag). When the
   * deleted variant was the item's default, the oldest remaining variant is
   * promoted on the same transaction with its own `item_variant.updated`
   * audit row; with no remaining variant, the item is left without a
   * default until one is created. An `item_variant.deleted` activity row is
   * written on the same transaction.
   *
   * Returns null when the item or the variant does not exist in this scope.
   */
  async deleteItemVariant(
    props: DeleteItemVariantProps,
  ): Promise<UpdateItemVariantResponse> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return { variant: null };
    }

    const { variant: existing } = await this.getItemVariantById(props);

    if (!existing) {
      return { variant: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { variant, events } = await this.db.transaction(async (tx) => {
      const events: Array<Awaited<ReturnType<EventLogger["record"]>>> = [];

      const [variant] = await tx
        .delete(itemVariants)
        .where(
          and(
            eq(itemVariants.id, props.variantId),
            eq(itemVariants.menuItemId, props.itemId),
          ),
        )
        .returning();

      if (!variant) {
        throw new InternalError("item variant delete returned no row");
      }

      await new ActivityLogger(tx).recordChange(itemVariantActivity, {
        organizationId: scoped.organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "deleted",
        entityId: variant.id,
        before: existing,
      });

      events.push(
        await new EventLogger(tx).record({
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.item_variant.deleted",
          payload: { itemId: props.itemId, variantId: variant.id },
          actorUserId: props.userId,
        }),
      );

      if (existing.isDefault) {
        const [remaining] = await tx
          .select()
          .from(itemVariants)
          .where(eq(itemVariants.menuItemId, props.itemId))
          .orderBy(asc(itemVariants.position), asc(itemVariants.createdAt))
          .limit(1);

        if (remaining) {
          const [promoted] = await tx
            .update(itemVariants)
            .set({ isDefault: true })
            .where(eq(itemVariants.id, remaining.id))
            .returning();

          if (!promoted) {
            throw new InternalError(
              "item variant default promotion returned no row",
            );
          }

          await new ActivityLogger(tx).recordChange(itemVariantActivity, {
            organizationId: scoped.organizationId,
            workspaceId: props.workspaceId,
            actor: { userId: props.userId, label: actorLabel },
            action: "updated",
            entityId: promoted.id,
            before: remaining,
            after: promoted,
          });

          events.push(
            await new EventLogger(tx).record({
              organizationId: scoped.organizationId,
              workspaceId: props.workspaceId,
              type: "catalog.item_variant.updated",
              payload: { itemId: props.itemId, variantId: promoted.id },
              actorUserId: props.userId,
            }),
          );
        }
      }

      return { variant, events };
    });

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { variant };
  }

  /**
   * Returns the variant scoped to the item, or null when the id is unknown
   * or belongs to another item.
   */
  private async getItemVariantById(props: {
    variantId: string;
    itemId: string;
  }): Promise<UpdateItemVariantResponse> {
    const [variant] = await this.db
      .select()
      .from(itemVariants)
      .where(
        and(
          eq(itemVariants.id, props.variantId),
          eq(itemVariants.menuItemId, props.itemId),
        ),
      )
      .limit(1);

    return { variant: variant ?? null };
  }

  /**
   * Resolves the parent item scoped to the workspace, for tenant scoping and
   * the audit rows' organization id. Returns null when the item does not
   * exist in this workspace.
   */
  private async getScopedItem(props: {
    itemId: string;
    workspaceId: string;
  }) {
    const [scoped] = await this.db
      .select({
        id: menuItems.id,
        organizationId: workspaces.organizationId,
      })
      .from(menuItems)
      .innerJoin(workspaces, eq(menuItems.workspaceId, workspaces.id))
      .where(
        and(
          eq(menuItems.id, props.itemId),
          eq(menuItems.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return scoped ?? null;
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
  GetItemVariantsProps,
  GetItemVariantsResponse,
  CreateItemVariantInput,
  CreateItemVariantProps,
  CreateItemVariantResponse,
  UpdateItemVariantInput,
  UpdateItemVariantProps,
  UpdateItemVariantResponse,
};
export {
  createItemVariantSchema,
  createItemVariantResponseSchema,
  updateItemVariantSchema,
  updateItemVariantResponseSchema,
  getItemVariantsResponseSchema,
  ItemVariantsService,
};
