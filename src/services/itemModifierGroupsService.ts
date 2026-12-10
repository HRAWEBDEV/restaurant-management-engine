import { z } from "@hono/zod-openapi";
import { and, asc, eq, max } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  itemModifierGroups,
  selectItemModifierGroupSchema,
} from "../db/schemas/itemModifierGroups";
import {
  modifierGroups,
  selectModifierGroupSchema,
} from "../db/schemas/modifierGroups";
import { menuItems } from "../db/schemas/menuItems";
import { workspaces } from "../db/schemas/workspaces";
import { modifierGroupActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const attachModifierGroupSchema = z.object({
  modifierGroupId: z.uuid(),
});

type AttachModifierGroupInput = z.infer<typeof attachModifierGroupSchema>;

type AttachModifierGroupProps = AttachModifierGroupInput & {
  itemId: string;
  workspaceId: string;
  userId: string;
};

const attachModifierGroupResponseSchema = z.object({
  attachment: selectItemModifierGroupSchema.nullable(),
});

type AttachModifierGroupResponse = z.infer<
  typeof attachModifierGroupResponseSchema
>;

type GetItemModifierGroupsProps = {
  itemId: string;
  workspaceId: string;
};

const getItemModifierGroupsResponseSchema = z.object({
  attachments: z.array(
    z.object({
      attachment: selectItemModifierGroupSchema,
      group: selectModifierGroupSchema,
    }),
  ),
});

type GetItemModifierGroupsResponse = z.infer<
  typeof getItemModifierGroupsResponseSchema
>;

type DetachModifierGroupProps = {
  itemId: string;
  modifierGroupId: string;
  workspaceId: string;
  userId: string;
};

/**
 * Data access service for item modifier group attachments — which groups
 * apply to which menu item, in display order. One group definition is
 * reusable across many items; one item may attach many groups.
 *
 * Every query is scoped through the item's workspace; permissions are
 * enforced by the route layer. Attach validates that item and group share
 * the workspace and appends at max position + 1; a pair already attached
 * raises `ConflictError`. Composition changes record against the group
 * (entity: the group, summary naming the item) with a
 * `catalog.modifier_group.attached` / `.detached` event so consumers refetch
 * the item's groups. Accepts either the shared db instance or a transaction
 * executor, so the same service can be reused inside `db.transaction(...)`
 * blocks.
 */
class ItemModifierGroupsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns the item's attached groups with their full rows, position first
   * (oldest created breaks ties) — archived groups included; the composite
   * menu read filters by `is_active`. Returns null when the item does not
   * exist in this workspace.
   */
  async getItemModifierGroups(
    props: GetItemModifierGroupsProps,
  ): Promise<GetItemModifierGroupsResponse | null> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return null;
    }

    const rows = await this.db
      .select({ attachment: itemModifierGroups, group: modifierGroups })
      .from(itemModifierGroups)
      .innerJoin(
        modifierGroups,
        eq(itemModifierGroups.modifierGroupId, modifierGroups.id),
      )
      .where(eq(itemModifierGroups.menuItemId, props.itemId))
      .orderBy(
        asc(itemModifierGroups.position),
        asc(itemModifierGroups.createdAt),
      );

    return { attachments: rows };
  }

  /**
   * Attaches a group to the item, appended to the end of its order (max
   * position + 1). Item and group must share the workspace; a pair already
   * attached raises `ConflictError`. A `modifier_group.attached` activity row
   * (entity: the group, summary naming the item) and a notification-only
   * event row (payload keyed by group and item) are written on the same
   * transaction.
   *
   * Returns null when the item or the group does not exist in this workspace.
   */
  async attachModifierGroup(
    props: AttachModifierGroupProps,
  ): Promise<AttachModifierGroupResponse> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return { attachment: null };
    }

    const group = await this.getScopedGroup({
      modifierGroupId: props.modifierGroupId,
      workspaceId: props.workspaceId,
    });

    if (!group) {
      return { attachment: null };
    }

    const [maxRow] = await this.db
      .select({ maxPosition: max(itemModifierGroups.position) })
      .from(itemModifierGroups)
      .where(eq(itemModifierGroups.menuItemId, props.itemId));

    const position = (maxRow?.maxPosition ?? -1) + 1;
    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { attachment, event } = await this.db.transaction(async (tx) => {
        const [attachment] = await tx
          .insert(itemModifierGroups)
          .values({
            menuItemId: props.itemId,
            modifierGroupId: props.modifierGroupId,
            position,
          })
          .returning();

        if (!attachment) {
          throw new InternalError("item modifier group insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(modifierGroupActivity, {
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "attached",
          entityId: props.modifierGroupId,
          summary: `${actorLabel} attached modifier group "${group.name}" to menu item "${scoped.name}"`,
        });

        const event = await new EventLogger(tx).record({
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.modifier_group.attached",
          payload: {
            modifierGroupId: props.modifierGroupId,
            itemId: props.itemId,
          },
          actorUserId: props.userId,
        });

        return { attachment, event };
      });

      dispatchDomainEvent(event);

      return { attachment };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "this modifier group is already attached to the menu item",
        );
      }

      throw error;
    }
  }

  /**
   * Detaches the group from the item. A `modifier_group.detached` activity
   * row (entity: the group, summary naming the item) and a notification-only
   * event row are written on the same transaction.
   *
   * Returns null when the item or the attachment does not exist in this
   * scope.
   */
  async detachModifierGroup(
    props: DetachModifierGroupProps,
  ): Promise<AttachModifierGroupResponse> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return { attachment: null };
    }

    const [existing] = await this.db
      .select()
      .from(itemModifierGroups)
      .where(
        and(
          eq(itemModifierGroups.menuItemId, props.itemId),
          eq(itemModifierGroups.modifierGroupId, props.modifierGroupId),
        ),
      )
      .limit(1);

    if (!existing) {
      return { attachment: null };
    }

    const group = await this.getScopedGroup({
      modifierGroupId: props.modifierGroupId,
      workspaceId: props.workspaceId,
    });

    const actorLabel = await this.getActorLabel(props.userId);

    const { attachment, event } = await this.db.transaction(async (tx) => {
      const [attachment] = await tx
        .delete(itemModifierGroups)
        .where(
          and(
            eq(itemModifierGroups.menuItemId, props.itemId),
            eq(itemModifierGroups.modifierGroupId, props.modifierGroupId),
          ),
        )
        .returning();

      if (!attachment) {
        throw new InternalError("item modifier group delete returned no row");
      }

      await new ActivityLogger(tx).recordChange(modifierGroupActivity, {
        organizationId: scoped.organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "detached",
        entityId: props.modifierGroupId,
        summary: `${actorLabel} detached modifier group "${group?.name ?? "unknown"}" from menu item "${scoped.name}"`,
      });

      const event = await new EventLogger(tx).record({
        organizationId: scoped.organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.modifier_group.detached",
        payload: {
          modifierGroupId: props.modifierGroupId,
          itemId: props.itemId,
        },
        actorUserId: props.userId,
      });

      return { attachment, event };
    });

    dispatchDomainEvent(event);

    return { attachment };
  }

  /**
   * Resolves the item scoped to the workspace, for tenant scoping, the audit
   * rows' organization id, and the attachment summaries' item name. Returns
   * null when the item does not exist in this workspace.
   */
  private async getScopedItem(props: {
    itemId: string;
    workspaceId: string;
  }) {
    const [scoped] = await this.db
      .select({
        id: menuItems.id,
        name: menuItems.name,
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
   * Resolves the group scoped to the workspace, for the attachment
   * summaries' group name. Returns null when the group does not exist in
   * this workspace.
   */
  private async getScopedGroup(props: {
    modifierGroupId: string;
    workspaceId: string;
  }) {
    const [group] = await this.db
      .select({ id: modifierGroups.id, name: modifierGroups.name })
      .from(modifierGroups)
      .where(
        and(
          eq(modifierGroups.id, props.modifierGroupId),
          eq(modifierGroups.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return group ?? null;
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
  AttachModifierGroupInput,
  AttachModifierGroupProps,
  AttachModifierGroupResponse,
  GetItemModifierGroupsProps,
  GetItemModifierGroupsResponse,
};
export {
  attachModifierGroupSchema,
  attachModifierGroupResponseSchema,
  getItemModifierGroupsResponseSchema,
  ItemModifierGroupsService,
};
