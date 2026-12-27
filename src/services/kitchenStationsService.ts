import { z } from "@hono/zod-openapi";
import { and, asc, eq, max } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  kitchenStations,
  selectKitchenStationSchema,
  type KitchenStation,
} from "../db/schemas/kitchenStations";
import { workspaces } from "../db/schemas/workspaces";
import { kitchenStationActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const createStationSchema = z.object({
  name: z.string().min(1).max(100),
});

type CreateStationInput = z.infer<typeof createStationSchema>;

type CreateStationProps = CreateStationInput & {
  workspaceId: string;
  userId: string;
};

type ResolveDefaultStationProps = {
  workspaceId: string;
  /** The shared db or the caller's transaction executor. */
  executor: DBExecutor;
};

/**
 * The catch-all station auto-created on a workspace's first un-routed item
 * (docs/plan/05-kitchen.md): items whose menu item carries no station_id
 * route here when the workspace has no stations yet.
 */
const DEFAULT_STATION_NAME = "Expo";

const createStationResponseSchema = z.object({
  station: selectKitchenStationSchema.nullable(),
});

type CreateStationResponse = z.infer<typeof createStationResponseSchema>;

const updateStationSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  // Phase 5: position is the routing config — the station first by position
  // is the default station items without a station_id route to.
  position: z.number().int().min(0).optional(),
});

type UpdateStationInput = z.infer<typeof updateStationSchema>;

type UpdateStationProps = UpdateStationInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateStationResponseSchema = z.object({
  station: selectKitchenStationSchema.nullable(),
});

type UpdateStationResponse = z.infer<typeof updateStationResponseSchema>;

const getKitchenStationsFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetKitchenStationsFilters = z.infer<
  typeof getKitchenStationsFiltersSchema
>;

type GetKitchenStationsProps = {
  filters: GetKitchenStationsFilters;
};

const getKitchenStationsResponseSchema = z.object({
  stations: z.array(selectKitchenStationSchema),
});

type GetKitchenStationsResponse = z.infer<
  typeof getKitchenStationsResponseSchema
>;

type GetKitchenStationByIdProps = {
  id: string;
  workspaceId: string;
};

const getKitchenStationByIdResponseSchema = z.object({
  station: selectKitchenStationSchema.nullable(),
});

type GetKitchenStationByIdResponse = z.infer<
  typeof getKitchenStationByIdResponseSchema
>;

const reorderStationsSchema = z.object({
  stationIds: z.array(z.uuid()).min(1),
});

type ReorderStationsInput = z.infer<typeof reorderStationsSchema>;

type ReorderStationsProps = ReorderStationsInput & {
  workspaceId: string;
  userId: string;
};

const reorderStationsResponseSchema = z.object({
  stations: z.array(selectKitchenStationSchema),
});

type ReorderStationsResponse = z.infer<typeof reorderStationsResponseSchema>;

type DeleteStationProps = GetKitchenStationByIdProps & { userId: string };

/**
 * Data access service for kitchen stations — the named prep stations menu
 * items route to (routing rules extend in Phase 5).
 *
 * Every query is scoped by `workspaceId`; permissions are enforced by the
 * route layer. Deletion is a hard delete: menu items lose their routing via
 * the set-null FK. Accepts either the shared db instance or a transaction
 * executor, so the same service can be reused inside `db.transaction(...)`
 * blocks.
 */
class KitchenStationsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every station of the workspace, position first (oldest created
   * breaks ties).
   */
  async getKitchenStations(
    props: GetKitchenStationsProps,
  ): Promise<GetKitchenStationsResponse> {
    const stations = await this.db
      .select()
      .from(kitchenStations)
      .where(eq(kitchenStations.workspaceId, props.filters.workspaceId))
      .orderBy(asc(kitchenStations.position), asc(kitchenStations.createdAt));

    return { stations };
  }

  /**
   * Returns a single station scoped to the workspace, or null when the id is
   * unknown or belongs to another workspace.
   */
  async getKitchenStationById(
    props: GetKitchenStationByIdProps,
  ): Promise<GetKitchenStationByIdResponse> {
    const [station] = await this.db
      .select()
      .from(kitchenStations)
      .where(
        and(
          eq(kitchenStations.id, props.id),
          eq(kitchenStations.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return { station: station ?? null };
  }

  /**
   * Creates a station in the workspace, appended to the end of the current
   * order (max position + 1). A name already used in the workspace raises
   * `ConflictError`. A `kitchen_station.created` activity row and a
   * notification-only event row are written on the same transaction.
   *
   * Returns null when the workspace does not exist.
   */
  async createStation(
    props: CreateStationProps,
  ): Promise<CreateStationResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { station: null };
    }

    const [maxRow] = await this.db
      .select({ maxPosition: max(kitchenStations.position) })
      .from(kitchenStations)
      .where(eq(kitchenStations.workspaceId, props.workspaceId));

    const position = (maxRow?.maxPosition ?? -1) + 1;
    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { station, event } = await this.db.transaction(async (tx) => {
        const [station] = await tx
          .insert(kitchenStations)
          .values({
            workspaceId: props.workspaceId,
            name: props.name,
            position,
          })
          .returning();

        if (!station) {
          throw new InternalError("kitchen station insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(kitchenStationActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: station.id,
          after: station,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.station.created",
          payload: { stationId: station.id },
          actorUserId: props.userId,
        });

        return { station, event };
      });

      dispatchDomainEvent(event);

      return { station };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("station name already exists in this workspace");
      }

      throw error;
    }
  }

  /**
   * Updates a station's name scoped to the workspace. A no-change request
   * returns the current row without writing an audit row. A name already
   * used by another station of the workspace raises `ConflictError`. A
   * `kitchen_station.updated` activity row with the field-level diff is
   * written on the same transaction.
   *
   * Returns null when the station does not exist in this workspace.
   */
  async updateStation(
    props: UpdateStationProps,
  ): Promise<UpdateStationResponse> {
    const { station: existing } = await this.getKitchenStationById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { station: null };
    }

    if (props.name === undefined && props.position === undefined) {
      return { station: existing };
    }

    const name = props.name ?? existing.name;
    const position = props.position ?? existing.position;

    if (name === existing.name && position === existing.position) {
      return { station: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { station: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { station, event } = await this.db.transaction(async (tx) => {
        const [station] = await tx
          .update(kitchenStations)
          .set({ name, position })
          .where(
            and(
              eq(kitchenStations.id, props.id),
              eq(kitchenStations.workspaceId, props.workspaceId),
            ),
          )
          .returning();

        if (!station) {
          throw new InternalError("kitchen station update returned no row");
        }

        await new ActivityLogger(tx).recordChange(kitchenStationActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: station.id,
          before: existing,
          after: station,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.station.updated",
          payload: { stationId: station.id },
          actorUserId: props.userId,
        });

        return { station, event };
      });

      dispatchDomainEvent(event);

      return { station };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("station name already exists in this workspace");
      }

      throw error;
    }
  }

  /**
   * Rewrites the positions of the workspace's stations from a full ordered
   * id list — the client sends every station id exactly once, in display
   * order, and positions become 0..n-1. A list that does not match the
   * workspace's current stations (stale view, foreign id, duplicate) raises
   * `ConflictError`, so a reorder never silently drops or resurrects rows.
   *
   * Position is also routing config (the first station by position is the
   * default station), so a move changes routing alongside display order.
   * Each station whose position actually changed writes a
   * `kitchen_station.updated` activity row (diff on `position`) and a
   * `catalog.station.updated` event on the same transaction. Returns the
   * stations in the new order.
   */
  async reorderStations(
    props: ReorderStationsProps,
  ): Promise<ReorderStationsResponse> {
    const { stations: existing } = await this.getKitchenStations({
      filters: { workspaceId: props.workspaceId },
    });

    const existingIds = new Set(existing.map((station) => station.id));
    const requestedIds = new Set(props.stationIds);

    const isSameSet =
      existing.length === props.stationIds.length &&
      props.stationIds.every((id) => existingIds.has(id)) &&
      existing.every((station) => requestedIds.has(station.id));

    if (!isSameSet) {
      throw new ConflictError(
        "station ids do not match the workspace's stations",
      );
    }

    if (existing.length === 0) {
      return { stations: [] };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { stations: [] };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const targetPositions = new Map(
      props.stationIds.map((id, index) => [id, index] as const),
    );

    const { stations, events } = await this.db.transaction(async (tx) => {
      const updatedById = new Map<string, KitchenStation>();
      const events: Array<Awaited<ReturnType<EventLogger["record"]>>> = [];

      for (const station of existing) {
        const nextPosition = targetPositions.get(station.id) ?? -1;

        if (nextPosition === station.position) {
          updatedById.set(station.id, station);
          continue;
        }

        const [updated] = await tx
          .update(kitchenStations)
          .set({ position: nextPosition })
          .where(eq(kitchenStations.id, station.id))
          .returning();

        if (!updated) {
          throw new InternalError("kitchen station reorder returned no row");
        }

        await new ActivityLogger(tx).recordChange(kitchenStationActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: updated.id,
          before: station,
          after: updated,
          summary: `${actorLabel} reordered station "${updated.name}"`,
        });

        events.push(
          await new EventLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            type: "catalog.station.updated",
            payload: { stationId: updated.id },
            actorUserId: props.userId,
          }),
        );

        updatedById.set(updated.id, updated);
      }

      const stations = props.stationIds
        .map((id) => updatedById.get(id))
        .filter((station) => station !== undefined);

      return { stations, events };
    });

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { stations };
  }

  /**
   * Hard-deletes a station scoped to the workspace — menu items routed to it
   * lose their routing through the set-null FK. A `kitchen_station.deleted`
   * activity row is written on the same transaction.
   *
   * Returns null when the station does not exist in this workspace.
   */
  async deleteStation(
    props: DeleteStationProps,
  ): Promise<UpdateStationResponse> {
    const { station: existing } = await this.getKitchenStationById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { station: null };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { station: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { station, event } = await this.db.transaction(async (tx) => {
      const [station] = await tx
        .delete(kitchenStations)
        .where(
          and(
            eq(kitchenStations.id, props.id),
            eq(kitchenStations.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!station) {
        throw new InternalError("kitchen station delete returned no row");
      }

      await new ActivityLogger(tx).recordChange(kitchenStationActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "deleted",
        entityId: station.id,
        before: existing,
        after: null,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.station.deleted",
        payload: { stationId: station.id },
        actorUserId: props.userId,
      });

      return { station, event };
    });

    dispatchDomainEvent(event);

    return { station };
  }

  /**
   * Resolves the station an item without a `station_id` routes to (docs/
   * plan/05-kitchen.md): the workspace's first station by position; when the
   * workspace has no stations at all, the "Expo" catch-all is created on
   * first use. Must run inside the caller's transaction so the catch-all's
   * first use is atomic with the ticket creation that needs it.
   *
   * Returns null only when the workspace does not exist.
   */
  async resolveDefaultStation(
    props: ResolveDefaultStationProps,
  ): Promise<KitchenStation | null> {
    const [first] = await props.executor
      .select()
      .from(kitchenStations)
      .where(eq(kitchenStations.workspaceId, props.workspaceId))
      .orderBy(asc(kitchenStations.position), asc(kitchenStations.createdAt))
      .limit(1);

    if (first) {
      return first;
    }

    const [expo] = await props.executor
      .insert(kitchenStations)
      .values({
        workspaceId: props.workspaceId,
        name: DEFAULT_STATION_NAME,
        position: 0,
      })
      .onConflictDoNothing({
        target: [kitchenStations.workspaceId, kitchenStations.name],
      })
      .returning();

    if (expo) {
      return expo;
    }

    // Lost a create race against a concurrent first use (or the workspace
    // pre-created a station between the select and the insert): re-read.
    const [retry] = await props.executor
      .select()
      .from(kitchenStations)
      .where(eq(kitchenStations.workspaceId, props.workspaceId))
      .orderBy(asc(kitchenStations.position), asc(kitchenStations.createdAt))
      .limit(1);

    return retry ?? null;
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
  GetKitchenStationsProps,
  GetKitchenStationsFilters,
  GetKitchenStationsResponse,
  GetKitchenStationByIdProps,
  GetKitchenStationByIdResponse,
  CreateStationInput,
  CreateStationProps,
  CreateStationResponse,
  UpdateStationInput,
  UpdateStationProps,
  UpdateStationResponse,
  ReorderStationsInput,
  ReorderStationsProps,
  ReorderStationsResponse,
  ResolveDefaultStationProps,
};
export {
  createStationSchema,
  createStationResponseSchema,
  updateStationSchema,
  updateStationResponseSchema,
  reorderStationsSchema,
  reorderStationsResponseSchema,
  getKitchenStationsFiltersSchema,
  getKitchenStationsResponseSchema,
  getKitchenStationByIdResponseSchema,
  DEFAULT_STATION_NAME,
  KitchenStationsService,
};
