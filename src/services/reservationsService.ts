import { z } from "@hono/zod-openapi";
import { and, asc, eq } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  reservationStatuses,
  reservations,
  selectReservationSchema,
  type Reservation,
} from "../db/schemas/reservations";
import { tables } from "../db/schemas/tables";
import { tableStateHistory } from "../db/schemas/tableStateHistory";
import { workspaces } from "../db/schemas/workspaces";
import { reservationActivity, tableActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

type ReservationStatus = (typeof reservationStatuses)[number];

/**
 * The legal edges of the reservation lifecycle (docs/plan/03-floor.md):
 * pending -> confirmed -> seated, with cancelled / no_show reachable from
 * pending and confirmed. `seated` is only reachable through the seat
 * endpoint, which also drives the table's state machine.
 */
const legalReservationStatusTransitions: Record<
  ReservationStatus,
  readonly ReservationStatus[]
> = {
  pending: ["confirmed", "cancelled", "no_show"],
  confirmed: ["seated", "cancelled", "no_show"],
  seated: [],
  cancelled: [],
  no_show: [],
};

const createReservationSchema = z.object({
  guestName: z.string().min(1).max(100),
  guestPhone: z.string().min(1).max(30).nullish(),
  partySize: z.number().int().min(1),
  scheduledFor: z.iso.datetime(),
  tableId: z.uuid().nullish(),
  notes: z.string().max(2000).nullish(),
});

type CreateReservationInput = z.infer<typeof createReservationSchema>;

type CreateReservationProps = CreateReservationInput & {
  workspaceId: string;
  userId: string;
};

const createReservationResponseSchema = z.object({
  reservation: selectReservationSchema.nullable(),
});

type CreateReservationResponse = z.infer<typeof createReservationResponseSchema>;

const updateReservationSchema = z.object({
  guestName: z.string().min(1).max(100).optional(),
  guestPhone: z.string().min(1).max(30).nullish(),
  partySize: z.number().int().min(1).optional(),
  scheduledFor: z.iso.datetime().optional(),
  tableId: z.uuid().nullish(),
  notes: z.string().max(2000).nullish(),
  // `seated` is only reachable through the seat endpoint, which also drives
  // the table's state machine; a plain PATCH cannot seat a reservation.
  status: z.enum(["confirmed", "cancelled", "no_show"]).optional(),
});

type UpdateReservationInput = z.infer<typeof updateReservationSchema>;

type UpdateReservationProps = UpdateReservationInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateReservationResponseSchema = z.object({
  reservation: selectReservationSchema.nullable(),
});

type UpdateReservationResponse = z.infer<typeof updateReservationResponseSchema>;

const getReservationsFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetReservationsFilters = z.infer<typeof getReservationsFiltersSchema>;

type GetReservationsProps = {
  filters: GetReservationsFilters;
};

const getReservationsResponseSchema = z.object({
  reservations: z.array(selectReservationSchema),
});

type GetReservationsResponse = z.infer<typeof getReservationsResponseSchema>;

type GetReservationByIdProps = {
  id: string;
  workspaceId: string;
};

const getReservationByIdResponseSchema = z.object({
  reservation: selectReservationSchema.nullable(),
});

type GetReservationByIdResponse = z.infer<
  typeof getReservationByIdResponseSchema
>;

type DeleteReservationProps = GetReservationByIdProps & { userId: string };

const seatReservationSchema = z.object({
  tableId: z.uuid(),
  overrideCapacity: z.boolean().optional(),
  reason: z.string().min(1).max(500).optional(),
});

type SeatReservationInput = z.infer<typeof seatReservationSchema>;

type SeatReservationProps = SeatReservationInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

/**
 * Data access service for reservations — the booking lifecycle and the
 * seat-with-assignment flow that bridges into the table state machine
 * (docs/plan/03-floor.md).
 *
 * Every query is scoped by `workspaceId`; permissions are enforced by the
 * route layer. Deletion is a hard delete (reservations are planning
 * records, not financial history). Accepts either the shared db instance
 * or a transaction executor, so the same service can be reused inside
 * `db.transaction(...)` blocks.
 */
class ReservationsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every reservation of the workspace, earliest first.
   */
  async getReservations(
    props: GetReservationsProps,
  ): Promise<GetReservationsResponse> {
    const rows = await this.db
      .select()
      .from(reservations)
      .where(eq(reservations.workspaceId, props.filters.workspaceId))
      .orderBy(asc(reservations.scheduledFor), asc(reservations.createdAt));

    return { reservations: rows };
  }

  /**
   * Returns a single reservation scoped to the workspace, or null when the
   * id is unknown or belongs to another workspace.
   */
  async getReservationById(
    props: GetReservationByIdProps,
  ): Promise<GetReservationByIdResponse> {
    const [reservation] = await this.db
      .select()
      .from(reservations)
      .where(
        and(
          eq(reservations.id, props.id),
          eq(reservations.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return { reservation: reservation ?? null };
  }

  /**
   * Creates a pending reservation in the workspace. The table, when
   * pre-assigned, must belong to the workspace. A `reservation.created`
   * activity row and a `floor.reservation.created` event are written on
   * the same transaction.
   *
   * Returns null when the workspace or table does not exist.
   */
  async createReservation(
    props: CreateReservationProps,
  ): Promise<CreateReservationResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { reservation: null };
    }

    if (props.tableId) {
      const tableExists = await this.tableBelongsToWorkspace(
        props.tableId,
        props.workspaceId,
      );

      if (!tableExists) {
        return { reservation: null };
      }
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { reservation, event } = await this.db.transaction(async (tx) => {
      const [reservation] = await tx
        .insert(reservations)
        .values({
          workspaceId: props.workspaceId,
          guestName: props.guestName,
          guestPhone: props.guestPhone ?? null,
          partySize: props.partySize,
          scheduledFor: new Date(props.scheduledFor),
          tableId: props.tableId ?? null,
          notes: props.notes ?? null,
          createdBy: props.userId,
        })
        .returning();

      if (!reservation) {
        throw new InternalError("reservation insert returned no row");
      }

      await new ActivityLogger(tx).recordChange(reservationActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "created",
        entityId: reservation.id,
        after: reservation,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.reservation.created",
        payload: { reservationId: reservation.id },
        actorUserId: props.userId,
      });

      return { reservation, event };
    });

    dispatchDomainEvent(event);

    return { reservation };
  }

  /**
   * Updates a reservation's details and/or status scoped to the workspace.
   * Status moves follow the lifecycle map (seating happens only through the
   * seat endpoint); a terminal reservation (seated, cancelled, no-show)
   * accepts no further changes. A no-change request returns the current
   * row without writing an audit row. The transition's activity row uses
   * the verb itself (`confirmed` / `cancelled` / `no_show`) and the
   * matching event is emitted; detail-only edits record as `updated`.
   *
   * Returns null when the reservation or table does not exist in this
   * workspace.
   */
  async updateReservation(
    props: UpdateReservationProps,
  ): Promise<UpdateReservationResponse> {
    const { reservation: existing } = await this.getReservationById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { reservation: null };
    }

    if (props.tableId !== undefined && props.tableId !== null) {
      const tableExists = await this.tableBelongsToWorkspace(
        props.tableId,
        props.workspaceId,
      );

      if (!tableExists) {
        return { reservation: null };
      }
    }

    const detailChanges = this.buildDetailChanges(existing, props);
    const status = props.status;

    if (
      (status === undefined || status === existing.status) &&
      detailChanges === null
    ) {
      return { reservation: existing };
    }

    if (existing.status !== "pending" && existing.status !== "confirmed") {
      throw new ConflictError(
        `a ${existing.status} reservation accepts no further changes`,
      );
    }

    if (status && status !== existing.status) {
      const legalTargets = legalReservationStatusTransitions[existing.status];

      if (!legalTargets.includes(status)) {
        throw new ConflictError(
          `illegal reservation status transition from "${existing.status}" to "${status}"`,
        );
      }
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { reservation: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const action = status && status !== existing.status ? status : "updated";
    const eventType =
      action === "updated"
        ? "floor.reservation.updated"
        : (`floor.reservation.${action}` as const);

    const { reservation, event } = await this.db.transaction(async (tx) => {
      const [reservation] = await tx
        .update(reservations)
        .set({
          ...(detailChanges ?? {}),
          ...(status && status !== existing.status ? { status } : {}),
        })
        .where(
          and(
            eq(reservations.id, props.id),
            eq(reservations.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!reservation) {
        throw new InternalError("reservation update returned no row");
      }

      await new ActivityLogger(tx).recordChange(reservationActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action,
        entityId: reservation.id,
        before: existing,
        after: reservation,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: eventType,
        payload: { reservationId: reservation.id },
        actorUserId: props.userId,
      });

      return { reservation, event };
    });

    dispatchDomainEvent(event);

    return { reservation };
  }

  /**
   * Seats a reservation at a table: the reservation moves to `seated` with
   * the table assigned, and the table's state machine runs its `free ->
   * seated` edge through `TablesService.seatTable` on the same
   * transaction. The table must be free, active, and unmerged. Capacity
   * (`seat_count >= party_size`) is enforced unless `overrideCapacity` is
   * set with a mandatory reason.
   *
   * Returns null when the reservation or table does not exist in this
   * workspace.
   */
  async seatReservation(
    props: SeatReservationProps,
  ): Promise<UpdateReservationResponse> {
    const { reservation: existing } = await this.getReservationById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { reservation: null };
    }

    if (existing.status !== "pending" && existing.status !== "confirmed") {
      throw new ConflictError(
        `a ${existing.status} reservation cannot be seated`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { reservation: null };
    }

    const { table } = await this.getTableById(props.tableId, props.workspaceId);

    if (!table || !table.isActive) {
      return { reservation: null };
    }

    if (table.mergedIntoId) {
      throw new ConflictError("a merged table cannot be seated");
    }

    if (table.seatCount < existing.partySize) {
      if (!props.overrideCapacity) {
        throw new ConflictError(
          `table "${table.name}" seats ${table.seatCount} but the party is ${existing.partySize}`,
        );
      }

      if (!props.reason) {
        throw new ConflictError(
          "a capacity override requires a reason",
        );
      }
    }

    if (table.state !== "free") {
      throw new ConflictError(
        `table "${table.name}" is ${table.state}; only a free table can be seated`,
      );
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const overrideReason =
      props.overrideCapacity === true ? props.reason : undefined;
    const seatReason = overrideReason
      ? `reservation seat for "${existing.guestName}" (capacity override: ${overrideReason})`
      : `reservation seat for "${existing.guestName}"`;

    // One transaction drives both state machines: the table's free ->
    // seated edge (history, activity, event) and the reservation's move to
    // seated, so a failure rolls the whole seat back.
    const { reservation, events } = await this.db.transaction(async (tx) => {
      const [table] = await tx
        .update(tables)
        .set({ state: "seated" })
        .where(
          and(
            eq(tables.id, props.tableId),
            eq(tables.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!table) {
        throw new InternalError("reservation seat returned no table");
      }

      await tx.insert(tableStateHistory).values({
        tableId: table.id,
        // The pre-transaction state was validated as free above.
        fromState: "free",
        toState: "seated",
        reason: seatReason,
        actorUserId: props.userId,
      });

      await new ActivityLogger(tx).recordChange(tableActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "seated",
        entityId: table.id,
        summary: `${actorLabel} seated table "${table.name}" (${seatReason})`,
      });

      const [reservation] = await tx
        .update(reservations)
        .set({ status: "seated", tableId: props.tableId })
        .where(
          and(
            eq(reservations.id, props.id),
            eq(reservations.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!reservation) {
        throw new InternalError("reservation seat returned no row");
      }

      await new ActivityLogger(tx).recordChange(reservationActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "seated",
        entityId: reservation.id,
        before: existing,
        after: reservation,
        summary: `${actorLabel} seated reservation for "${existing.guestName}" at table "${table.name}"`,
      });

      const tableEvent = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.table.seated",
        payload: { tableId: table.id },
        actorUserId: props.userId,
      });

      const reservationEvent = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.reservation.seated",
        payload: { reservationId: reservation.id },
        actorUserId: props.userId,
      });

      return {
        reservation,
        events: [tableEvent, reservationEvent],
      };
    });

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { reservation };
  }

  /**
   * Hard-deletes a reservation scoped to the workspace (planning records
   * are not financial history). A `reservation.deleted` activity row and a
   * `floor.reservation.deleted` event are written on the same transaction.
   *
   * Returns null when the reservation does not exist in this workspace.
   */
  async deleteReservation(
    props: DeleteReservationProps,
  ): Promise<UpdateReservationResponse> {
    const { reservation: existing } = await this.getReservationById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { reservation: null };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { reservation: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { reservation, event } = await this.db.transaction(async (tx) => {
      const [reservation] = await tx
        .delete(reservations)
        .where(
          and(
            eq(reservations.id, props.id),
            eq(reservations.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!reservation) {
        throw new InternalError("reservation delete returned no row");
      }

      await new ActivityLogger(tx).recordChange(reservationActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "deleted",
        entityId: reservation.id,
        before: existing,
        after: null,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.reservation.deleted",
        payload: { reservationId: reservation.id },
        actorUserId: props.userId,
      });

      return { reservation, event };
    });

    dispatchDomainEvent(event);

    return { reservation };
  }

  /**
   * Builds the detail-only change set (everything except `status`) from the
   * incoming props; null when nothing would change.
   */
  private buildDetailChanges(
    existing: Reservation,
    props: UpdateReservationProps,
  ): Partial<Reservation> | null {
    const changes: Partial<Reservation> = {};

    if (props.guestName !== undefined && props.guestName !== existing.guestName) {
      changes.guestName = props.guestName;
    }

    if (
      props.guestPhone !== undefined &&
      (props.guestPhone ?? null) !== existing.guestPhone
    ) {
      changes.guestPhone = props.guestPhone ?? null;
    }

    if (
      props.partySize !== undefined &&
      props.partySize !== existing.partySize
    ) {
      changes.partySize = props.partySize;
    }

    if (props.scheduledFor !== undefined) {
      const scheduledFor = new Date(props.scheduledFor);

      if (scheduledFor.getTime() !== existing.scheduledFor.getTime()) {
        changes.scheduledFor = scheduledFor;
      }
    }

    if (
      props.tableId !== undefined &&
      (props.tableId ?? null) !== existing.tableId
    ) {
      changes.tableId = props.tableId ?? null;
    }

    if (props.notes !== undefined && (props.notes ?? null) !== existing.notes) {
      changes.notes = props.notes ?? null;
    }

    return Object.keys(changes).length > 0 ? changes : null;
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

  private async tableBelongsToWorkspace(tableId: string, workspaceId: string) {
    const [table] = await this.db
      .select({ id: tables.id })
      .from(tables)
      .where(and(eq(tables.id, tableId), eq(tables.workspaceId, workspaceId)))
      .limit(1);

    return table !== undefined;
  }

  /** Full table row scoped to the workspace, or null. */
  private async getTableById(tableId: string, workspaceId: string) {
    const [table] = await this.db
      .select()
      .from(tables)
      .where(and(eq(tables.id, tableId), eq(tables.workspaceId, workspaceId)))
      .limit(1);

    return { table: table ?? null };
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
  ReservationStatus,
  GetReservationsProps,
  GetReservationsFilters,
  GetReservationsResponse,
  GetReservationByIdProps,
  GetReservationByIdResponse,
  CreateReservationInput,
  CreateReservationProps,
  CreateReservationResponse,
  UpdateReservationInput,
  UpdateReservationProps,
  UpdateReservationResponse,
  DeleteReservationProps,
  SeatReservationInput,
  SeatReservationProps,
};
export {
  legalReservationStatusTransitions,
  createReservationSchema,
  createReservationResponseSchema,
  updateReservationSchema,
  updateReservationResponseSchema,
  getReservationsFiltersSchema,
  getReservationsResponseSchema,
  getReservationByIdResponseSchema,
  seatReservationSchema,
  ReservationsService,
};
