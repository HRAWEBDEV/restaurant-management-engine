import { z } from "@hono/zod-openapi";
import { and, asc, eq } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  availabilityWindows,
  selectAvailabilityWindowSchema,
} from "../db/schemas/availabilityWindows";
import { menuItems } from "../db/schemas/menuItems";
import { workspaces } from "../db/schemas/workspaces";
import { availabilityWindowActivity } from "../utils/activityDefinitions";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const HH_MM_TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const createAvailabilityWindowSchema = z
  .object({
    // 0 = Sunday .. 6 = Saturday (JS Date.getDay); at least one day.
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1),
    startTime: z.string().regex(HH_MM_TIME_REGEX, "startTime must be HH:MM"),
    endTime: z.string().regex(HH_MM_TIME_REGEX, "endTime must be HH:MM"),
    // Optional seasonal scoping, inclusive on both ends.
    effectiveFrom: z
      .string()
      .regex(ISO_DATE_REGEX, "effectiveFrom must be YYYY-MM-DD")
      .nullable()
      .optional(),
    effectiveUntil: z
      .string()
      .regex(ISO_DATE_REGEX, "effectiveUntil must be YYYY-MM-DD")
      .nullable()
      .optional(),
  })
  .refine((window) => window.startTime !== window.endTime, {
    message: "startTime and endTime cannot be equal (zero-length window)",
  });

type CreateAvailabilityWindowInput = z.infer<
  typeof createAvailabilityWindowSchema
>;

type CreateAvailabilityWindowProps = CreateAvailabilityWindowInput & {
  itemId: string;
  workspaceId: string;
  userId: string;
};

const createAvailabilityWindowResponseSchema = z.object({
  window: selectAvailabilityWindowSchema.nullable(),
});

type CreateAvailabilityWindowResponse = z.infer<
  typeof createAvailabilityWindowResponseSchema
>;

type GetAvailabilityWindowsProps = {
  itemId: string;
  workspaceId: string;
};

const getAvailabilityWindowsResponseSchema = z.object({
  windows: z.array(selectAvailabilityWindowSchema),
});

type GetAvailabilityWindowsResponse = z.infer<
  typeof getAvailabilityWindowsResponseSchema
>;

type DeleteAvailabilityWindowProps = GetAvailabilityWindowsProps & {
  windowId: string;
  userId: string;
};

/**
 * Data access service for availability windows — the recurring orderable
 * windows of a menu item ("weekdays 11:00-14:00"), interpreted in the
 * workspace timezone at read time by the composite menu.
 *
 * Every query is scoped through the parent item's workspace; permissions
 * are enforced by the route layer. Windows are hard-deleted (scheduling
 * config, not order-referenced state) and immutable — changing a window is
 * delete and recreate. An endTime before startTime wraps midnight with
 * daysOfWeek naming the start day; an equal pair is rejected as a
 * zero-length window. Accepts either the shared db instance or a
 * transaction executor, so the same service can be reused inside
 * `db.transaction(...)` blocks.
 */
class AvailabilityWindowsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every window of the item, oldest created first. Returns null
   * when the item does not exist in this workspace.
   */
  async getAvailabilityWindows(
    props: GetAvailabilityWindowsProps,
  ): Promise<GetAvailabilityWindowsResponse | null> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return null;
    }

    const windows = await this.db
      .select()
      .from(availabilityWindows)
      .where(eq(availabilityWindows.menuItemId, props.itemId))
      .orderBy(asc(availabilityWindows.createdAt));

    return { windows };
  }

  /**
   * Creates a window on the item. An `availability_window.created` activity
   * row (summary naming the item) and a notification-only event row (payload
   * keyed by item and window) are written on the same transaction.
   *
   * Returns null when the item does not exist in this workspace.
   */
  async createAvailabilityWindow(
    props: CreateAvailabilityWindowProps,
  ): Promise<CreateAvailabilityWindowResponse> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return { window: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { window, event } = await this.db.transaction(async (tx) => {
      const [window] = await tx
        .insert(availabilityWindows)
        .values({
          menuItemId: props.itemId,
          daysOfWeek: props.daysOfWeek,
          // pg normalizes HH:MM to its time representation on its own.
          startTime: props.startTime,
          endTime: props.endTime,
          effectiveFrom: props.effectiveFrom ?? null,
          effectiveUntil: props.effectiveUntil ?? null,
        })
        .returning();

      if (!window) {
        throw new InternalError("availability window insert returned no row");
      }

      await new ActivityLogger(tx).recordChange(
        availabilityWindowActivity,
        {
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: window.id,
          after: window,
          summary: `${actorLabel} created availability window for menu item "${scoped.name}"`,
        },
      );

      const event = await new EventLogger(tx).record({
        organizationId: scoped.organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.availability_window.created",
        payload: { itemId: props.itemId, windowId: window.id },
        actorUserId: props.userId,
      });

      return { window, event };
    });

    dispatchDomainEvent(event);

    return { window };
  }

  /**
   * Hard-deletes a window scoped to the item's workspace. An
   * `availability_window.deleted` activity row (summary naming the item) and
   * a notification-only event row are written on the same transaction.
   *
   * Returns null when the item or the window does not exist in this scope.
   */
  async deleteAvailabilityWindow(
    props: DeleteAvailabilityWindowProps,
  ): Promise<CreateAvailabilityWindowResponse> {
    const scoped = await this.getScopedItem(props);

    if (!scoped) {
      return { window: null };
    }

    const { window: existing } = await this.getWindowById(props);

    if (!existing) {
      return { window: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { window, event } = await this.db.transaction(async (tx) => {
      const [window] = await tx
        .delete(availabilityWindows)
        .where(
          and(
            eq(availabilityWindows.id, props.windowId),
            eq(availabilityWindows.menuItemId, props.itemId),
          ),
        )
        .returning();

      if (!window) {
        throw new InternalError("availability window delete returned no row");
      }

      await new ActivityLogger(tx).recordChange(
        availabilityWindowActivity,
        {
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "deleted",
          entityId: window.id,
          before: existing,
          summary: `${actorLabel} deleted availability window for menu item "${scoped.name}"`,
        },
      );

      const event = await new EventLogger(tx).record({
        organizationId: scoped.organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.availability_window.deleted",
        payload: { itemId: props.itemId, windowId: window.id },
        actorUserId: props.userId,
      });

      return { window, event };
    });

    dispatchDomainEvent(event);

    return { window };
  }

  /**
   * Returns the window scoped to the item, or null when the id is unknown or
   * belongs to another item.
   */
  private async getWindowById(props: {
    windowId: string;
    itemId: string;
  }): Promise<CreateAvailabilityWindowResponse> {
    const [window] = await this.db
      .select()
      .from(availabilityWindows)
      .where(
        and(
          eq(availabilityWindows.id, props.windowId),
          eq(availabilityWindows.menuItemId, props.itemId),
        ),
      )
      .limit(1);

    return { window: window ?? null };
  }

  /**
   * Resolves the item scoped to the workspace, for tenant scoping, the audit
   * rows' organization id, and the audit summaries' item name. Returns null
   * when the item does not exist in this workspace.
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
  CreateAvailabilityWindowInput,
  CreateAvailabilityWindowProps,
  CreateAvailabilityWindowResponse,
  GetAvailabilityWindowsProps,
  GetAvailabilityWindowsResponse,
};
export {
  createAvailabilityWindowSchema,
  createAvailabilityWindowResponseSchema,
  getAvailabilityWindowsResponseSchema,
  AvailabilityWindowsService,
};
