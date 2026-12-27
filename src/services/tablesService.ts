import { z } from "@hono/zod-openapi";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  selectTableSchema,
  tableStates,
  tables,
  type Table,
} from "../db/schemas/tables";
import {
  selectTableStateHistorySchema,
  tableStateHistory,
} from "../db/schemas/tableStateHistory";
import { sections, selectSectionSchema } from "../db/schemas/sections";
import { workspaces } from "../db/schemas/workspaces";
import { tableActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

type TableState = (typeof tableStates)[number];

/**
 * The legal edges of the table state machine (docs/plan/03-floor.md).
 * `ordered`/`bill_requested` arrive with the order engine (Phase 4) and
 * payment settlement (Phase 6); `seated -> free` is the exceptional walk-out
 * edge, allowed only with a reason.
 */
const legalTableTransitions: Record<TableState, readonly TableState[]> = {
  free: ["seated"],
  seated: ["ordered", "free"],
  ordered: ["bill_requested"],
  bill_requested: ["dirty"],
  dirty: ["free"],
};

const createTableSchema = z.object({
  name: z.string().min(1).max(50),
  seatCount: z.number().int().min(1),
  sectionId: z.uuid().nullish(),
  posX: z.number().int().nullish(),
  posY: z.number().int().nullish(),
});

type CreateTableInput = z.infer<typeof createTableSchema>;

type CreateTableProps = CreateTableInput & {
  workspaceId: string;
  userId: string;
};

const createTableResponseSchema = z.object({
  table: selectTableSchema.nullable(),
});

type CreateTableResponse = z.infer<typeof createTableResponseSchema>;

const updateTableSchema = z.object({
  name: z.string().min(1).max(50).optional(),
  seatCount: z.number().int().min(1).optional(),
  sectionId: z.uuid().nullish(),
  posX: z.number().int().nullish(),
  posY: z.number().int().nullish(),
});

type UpdateTableInput = z.infer<typeof updateTableSchema>;

type UpdateTableProps = UpdateTableInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateTableResponseSchema = z.object({
  table: selectTableSchema.nullable(),
});

type UpdateTableResponse = z.infer<typeof updateTableResponseSchema>;

const getTablesFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetTablesFilters = z.infer<typeof getTablesFiltersSchema>;

type GetTablesProps = {
  filters: GetTablesFilters;
};

const getTablesResponseSchema = z.object({
  tables: z.array(selectTableSchema),
});

type GetTablesResponse = z.infer<typeof getTablesResponseSchema>;

type GetTableByIdProps = {
  id: string;
  workspaceId: string;
};

const getTableByIdResponseSchema = z.object({
  table: selectTableSchema.nullable(),
});

type GetTableByIdResponse = z.infer<typeof getTableByIdResponseSchema>;

type DeleteTableProps = GetTableByIdProps & { userId: string };

type GetTableStateHistoryProps = GetTableByIdProps;

const getTableStateHistoryResponseSchema = z.object({
  history: z.array(selectTableStateHistorySchema),
});

type GetTableStateHistoryResponse = z.infer<
  typeof getTableStateHistoryResponseSchema
>;

const saveLayoutSchema = z.object({
  tables: z
    .array(
      z.object({
        tableId: z.uuid(),
        posX: z.number().int(),
        posY: z.number().int(),
      }),
    )
    .min(1),
});

type SaveLayoutInput = z.infer<typeof saveLayoutSchema>;

type SaveLayoutProps = SaveLayoutInput & {
  workspaceId: string;
  userId: string;
};

const saveLayoutResponseSchema = z.object({
  tables: z.array(selectTableSchema),
});

type SaveLayoutResponse = z.infer<typeof saveLayoutResponseSchema>;

const transitionTableStateSchema = z.object({
  to: z.enum(tableStates),
  reason: z.string().min(1).max(500).optional(),
});

type TransitionTableStateInput = z.infer<typeof transitionTableStateSchema>;

type TransitionTableStateProps = TransitionTableStateInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const seatTableSchema = z.object({
  partySize: z.number().int().min(1),
  reason: z.string().min(1).max(500).optional(),
});

type SeatTableInput = z.infer<typeof seatTableSchema>;

type SeatTableProps = SeatTableInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const mergeTablesSchema = z.object({
  childTableIds: z.array(z.uuid()).min(1),
});

type MergeTablesInput = z.infer<typeof mergeTablesSchema>;

type MergeTablesProps = MergeTablesInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

type SplitTableProps = {
  id: string;
  workspaceId: string;
  userId: string;
};

type GetFloorGridProps = {
  filters: GetTablesFilters;
};

const getFloorGridResponseSchema = z.object({
  sections: z.array(
    selectSectionSchema.extend({
      tables: z.array(selectTableSchema),
    }),
  ),
  // Tables without a section render at the grid's root.
  tables: z.array(selectTableSchema),
});

type GetFloorGridResponse = z.infer<typeof getFloorGridResponseSchema>;

/**
 * Data access service for floor tables — CRUD, layout, the live state
 * machine, and merge/split (docs/plan/03-floor.md).
 *
 * Every query is scoped by `workspaceId`; permissions are enforced by the
 * route layer. Deletion is an archive (`is_active = false`); each state
 * transition appends a `table_state_history` row on the same transaction.
 * Accepts either the shared db instance or a transaction executor, so the
 * same service can be reused inside `db.transaction(...)` blocks.
 */
class TablesService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every table of the workspace, including archived and merged
   * rows (the floor grid read applies the operational hiding).
   */
  async getTables(props: GetTablesProps): Promise<GetTablesResponse> {
    const rows = await this.db
      .select()
      .from(tables)
      .where(eq(tables.workspaceId, props.filters.workspaceId))
      .orderBy(asc(tables.createdAt));

    return { tables: rows };
  }

  /**
   * Returns a single table scoped to the workspace, or null when the id is
   * unknown or belongs to another workspace.
   */
  async getTableById(props: GetTableByIdProps): Promise<GetTableByIdResponse> {
    const [table] = await this.db
      .select()
      .from(tables)
      .where(and(eq(tables.id, props.id), eq(tables.workspaceId, props.workspaceId)))
      .limit(1);

    return { table: table ?? null };
  }

  /**
   * Returns the append-only state history of a table, newest first.
   */
  async getTableStateHistory(
    props: GetTableStateHistoryProps,
  ): Promise<GetTableStateHistoryResponse> {
    const rows = await this.db
      .select({ history: tableStateHistory })
      .from(tableStateHistory)
      .innerJoin(
        tables,
        and(
          eq(tables.id, tableStateHistory.tableId),
          eq(tables.workspaceId, props.workspaceId),
        ),
      )
      .where(eq(tableStateHistory.tableId, props.id))
      .orderBy(asc(tableStateHistory.createdAt));

    return { history: rows.map((row) => row.history) };
  }

  /**
   * The floor grid read: active sections (position order) each with their
   * active, unmerged tables, plus the active unsectioned tables at the
   * root. Merged children are hidden — they live under their parent until
   * a split restores them.
   */
  async getFloorGrid(props: GetFloorGridProps): Promise<GetFloorGridResponse> {
    const [sectionRows, tableRows] = await Promise.all([
      this.db
        .select()
        .from(sections)
        .where(
          and(
            eq(sections.workspaceId, props.filters.workspaceId),
            eq(sections.isActive, true),
          ),
        )
        .orderBy(asc(sections.position), asc(sections.createdAt)),
      this.db
        .select()
        .from(tables)
        .where(
          and(
            eq(tables.workspaceId, props.filters.workspaceId),
            eq(tables.isActive, true),
            isNull(tables.mergedIntoId),
          ),
        )
        .orderBy(asc(tables.createdAt)),
    ]);

    const sectionTables = new Map<string, Table[]>();
    const unsectionedTables: Table[] = [];

    for (const table of tableRows) {
      if (table.sectionId) {
        const bucket = sectionTables.get(table.sectionId);
        if (bucket) {
          bucket.push(table);
        } else {
          sectionTables.set(table.sectionId, [table]);
        }
      } else {
        unsectionedTables.push(table);
      }
    }

    return {
      sections: sectionRows.map((section) => ({
        ...section,
        tables: sectionTables.get(section.id) ?? [],
      })),
      tables: unsectionedTables,
    };
  }

  /**
   * Creates a table in the workspace and writes the creation history row
   * (from null to free). The section, when supplied, must belong to the
   * workspace. A name already used in the workspace raises `ConflictError`.
   * A `floor_table.created` activity row and a `floor.table.created` event
   * are written on the same transaction.
   *
   * Returns null when the workspace or section does not exist.
   */
  async createTable(props: CreateTableProps): Promise<CreateTableResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { table: null };
    }

    if (props.sectionId) {
      const sectionExists = await this.sectionBelongsToWorkspace(
        props.sectionId,
        props.workspaceId,
      );

      if (!sectionExists) {
        return { table: null };
      }
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { table, event } = await this.db.transaction(async (tx) => {
        const [table] = await tx
          .insert(tables)
          .values({
            workspaceId: props.workspaceId,
            sectionId: props.sectionId ?? null,
            name: props.name,
            seatCount: props.seatCount,
            posX: props.posX ?? null,
            posY: props.posY ?? null,
          })
          .returning();

        if (!table) {
          throw new InternalError("table insert returned no row");
        }

        await tx.insert(tableStateHistory).values({
          tableId: table.id,
          fromState: null,
          toState: "free",
          reason: "created",
          actorUserId: props.userId,
        });

        await new ActivityLogger(tx).recordChange(tableActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: table.id,
          after: table,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "floor.table.created",
          payload: { tableId: table.id },
          actorUserId: props.userId,
        });

        return { table, event };
      });

      dispatchDomainEvent(event);

      return { table };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("table name already exists in this workspace");
      }

      throw error;
    }
  }

  /**
   * Updates a table's name, seats, section, and/or layout position scoped
   * to the workspace. A no-change request returns the current row without
   * writing an audit row. A name already used by another table raises
   * `ConflictError`. A `floor_table.updated` activity row with the
   * field-level diff and a `floor.table.updated` event are written on the
   * same transaction.
   *
   * Returns null when the table or section does not exist in this workspace.
   */
  async updateTable(props: UpdateTableProps): Promise<UpdateTableResponse> {
    const { table: existing } = await this.getTableById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { table: null };
    }

    if (props.sectionId !== undefined && props.sectionId !== null) {
      const sectionExists = await this.sectionBelongsToWorkspace(
        props.sectionId,
        props.workspaceId,
      );

      if (!sectionExists) {
        return { table: null };
      }
    }

    const name = props.name ?? existing.name;
    const seatCount = props.seatCount ?? existing.seatCount;
    const sectionId =
      props.sectionId === undefined ? existing.sectionId : props.sectionId;
    const posX = props.posX === undefined ? existing.posX : props.posX;
    const posY = props.posY === undefined ? existing.posY : props.posY;

    if (
      name === existing.name &&
      seatCount === existing.seatCount &&
      sectionId === existing.sectionId &&
      posX === existing.posX &&
      posY === existing.posY
    ) {
      return { table: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { table: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { table, event } = await this.db.transaction(async (tx) => {
        const [table] = await tx
          .update(tables)
          .set({ name, seatCount, sectionId, posX, posY })
          .where(and(eq(tables.id, props.id), eq(tables.workspaceId, props.workspaceId)))
          .returning();

        if (!table) {
          throw new InternalError("table update returned no row");
        }

        await new ActivityLogger(tx).recordChange(tableActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: table.id,
          before: existing,
          after: table,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "floor.table.updated",
          payload: { tableId: table.id },
          actorUserId: props.userId,
        });

        return { table, event };
      });

      dispatchDomainEvent(event);

      return { table };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("table name already exists in this workspace");
      }

      throw error;
    }
  }

  /**
   * Bulk-saves the grid layout (`pos_x`/`pos_y`) for the supplied tables.
   * Every table must belong to the workspace — one unknown id fails the
   * whole save. Only actually-moved tables write audit rows and events.
   *
   * Returns null when any table or the workspace does not exist.
   */
  async saveLayout(props: SaveLayoutProps): Promise<SaveLayoutResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { tables: [] };
    }

    const tableIds = props.tables.map((entry) => entry.tableId);
    const existingRows = await this.db
      .select()
      .from(tables)
      .where(
        and(eq(tables.workspaceId, props.workspaceId), inArray(tables.id, tableIds)),
      );

    if (existingRows.length !== new Set(tableIds).size) {
      return { tables: [] };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const layoutByTableId = new Map(
      props.tables.map((entry) => [entry.tableId, entry]),
    );

    const movedRows = existingRows.filter((existing) => {
      const layout = layoutByTableId.get(existing.id);

      return (
        layout !== undefined &&
        (layout.posX !== existing.posX || layout.posY !== existing.posY)
      );
    });

    if (movedRows.length === 0) {
      const unchanged = await this.db
        .select()
        .from(tables)
        .where(
          and(
            eq(tables.workspaceId, props.workspaceId),
            inArray(tables.id, tableIds),
          ),
        )
        .orderBy(asc(tables.createdAt));

      return { tables: unchanged };
    }

    const { tables: updated, events } = await this.db.transaction(
      async (tx) => {
        const results: Table[] = [];
        const events: Awaited<ReturnType<EventLogger["record"]>>[] = [];

        for (const existing of movedRows) {
          const layout = layoutByTableId.get(existing.id);

          if (!layout) {
            continue;
          }

          const [table] = await tx
            .update(tables)
            .set({ posX: layout.posX, posY: layout.posY })
            .where(
              and(
                eq(tables.id, existing.id),
                eq(tables.workspaceId, props.workspaceId),
              ),
            )
            .returning();

          if (!table) {
            throw new InternalError("layout update returned no row");
          }

          await new ActivityLogger(tx).recordChange(tableActivity, {
            organizationId,
            workspaceId: props.workspaceId,
            actor: { userId: props.userId, label: actorLabel },
            action: "updated",
            entityId: table.id,
            before: existing,
            after: table,
          });

          const event = await new EventLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            type: "floor.table.updated",
            payload: { tableId: table.id },
            actorUserId: props.userId,
          });

          results.push(table);
          events.push(event);
        }

        return { tables: results, events };
      },
    );

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { tables: updated };
  }

  /**
   * Archives a table (`is_active = false`) scoped to the workspace. A merge
   * parent cannot be archived while children point at it, and a table that
   * is not free must be cleaned first. A `floor_table.archived` activity
   * row and a `floor.table.archived` event are written on the same
   * transaction.
   *
   * Returns null when the table does not exist in this workspace.
   */
  async deleteTable(props: DeleteTableProps): Promise<UpdateTableResponse> {
    const { table: existing } = await this.getTableById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { table: null };
    }

    if (!existing.isActive) {
      return { table: existing };
    }

    if (existing.state !== "free") {
      throw new ConflictError(
        "only a free table can be removed; clean it first",
      );
    }

    const [mergedChild] = await this.db
      .select({ id: tables.id })
      .from(tables)
      .where(eq(tables.mergedIntoId, existing.id))
      .limit(1);

    if (mergedChild) {
      throw new ConflictError(
        "a table with tables merged into it cannot be removed; split first",
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { table: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { table, event } = await this.db.transaction(async (tx) => {
      const [table] = await tx
        .update(tables)
        .set({ isActive: false })
        .where(and(eq(tables.id, props.id), eq(tables.workspaceId, props.workspaceId)))
        .returning();

      if (!table) {
        throw new InternalError("table archive returned no row");
      }

      await new ActivityLogger(tx).recordChange(tableActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "archived",
        entityId: table.id,
        before: existing,
        after: table,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.table.archived",
        payload: { tableId: table.id },
        actorUserId: props.userId,
      });

      return { table, event };
    });

    dispatchDomainEvent(event);

    return { table };
  }

  /**
   * Restores an archived table (`is_active = true`) scoped to the
   * workspace — the un-archive edge of `deleteTable`. Already-active
   * tables return the current row without a new audit row. A table that
   * was archived while merged stays blocked (the split restores it); the
   * restored state is whatever the row carried when archived (always
   * `free`, since archive refuses a busy table). The restore cannot hit
   * the name unique index: the archived row still owns its name (the
   * index is unconditional on `(workspace_id, name)`). A
   * `floor_table.restored` activity row and a `floor.table.restored`
   * event are written on the same transaction.
   *
   * Returns null when the table does not exist in this workspace.
   */
  async restoreTable(props: DeleteTableProps): Promise<UpdateTableResponse> {
    const { table: existing } = await this.getTableById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { table: null };
    }

    if (existing.isActive) {
      return { table: existing };
    }

    if (existing.mergedIntoId) {
      throw new ConflictError(
        "a merged table cannot be restored; split it out first",
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { table: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { table, event } = await this.db.transaction(async (tx) => {
      const [table] = await tx
        .update(tables)
        .set({ isActive: true })
        .where(and(eq(tables.id, props.id), eq(tables.workspaceId, props.workspaceId)))
        .returning();

      if (!table) {
        throw new InternalError("table restore returned no row");
      }

      await new ActivityLogger(tx).recordChange(tableActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "restored",
        entityId: table.id,
        before: existing,
        after: table,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.table.restored",
        payload: { tableId: table.id },
        actorUserId: props.userId,
      });

      return { table, event };
    });

    dispatchDomainEvent(event);

    return { table };
  }

  /**
   * Moves a table along the state machine (`POST .../state { to, reason }`).
   * Illegal transitions raise `ConflictError`; the walk-out edge
   * (`seated -> free`) additionally requires a reason. A merged child
   * cannot be transitioned — split it out first. Every applied transition
   * appends a `table_state_history` row, writes a `floor_table.
   * state_changed` activity row, and emits `floor.table.state_changed`.
   *
   * Returns null when the table does not exist in this workspace.
   */
  async transitionTableState(
    props: TransitionTableStateProps,
  ): Promise<UpdateTableResponse> {
    const { table: existing } = await this.getTableById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { table: null };
    }

    if (existing.mergedIntoId) {
      throw new ConflictError(
        "a merged table cannot change state; split it out first",
      );
    }

    const legalTargets = legalTableTransitions[existing.state];

    if (!legalTargets.includes(props.to)) {
      throw new ConflictError(
        `illegal table state transition from "${existing.state}" to "${props.to}"`,
      );
    }

    if (existing.state === "seated" && props.to === "free" && !props.reason) {
      throw new ConflictError(
        "walking a seated table out requires a reason",
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { table: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { table, event } = await this.db.transaction(async (tx) => {
      const [table] = await tx
        .update(tables)
        .set({ state: props.to })
        .where(and(eq(tables.id, props.id), eq(tables.workspaceId, props.workspaceId)))
        .returning();

      if (!table) {
        throw new InternalError("table state transition returned no row");
      }

      await tx.insert(tableStateHistory).values({
        tableId: table.id,
        fromState: existing.state,
        toState: props.to,
        reason: props.reason ?? null,
        actorUserId: props.userId,
      });

      await new ActivityLogger(tx).recordChange(tableActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "state_changed",
        entityId: table.id,
        before: existing,
        after: table,
        summary: `${actorLabel} moved table "${table.name}" from ${existing.state} to ${props.to}`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.table.state_changed",
        payload: { tableId: table.id },
        actorUserId: props.userId,
      });

      return { table, event };
    });

    dispatchDomainEvent(event);

    return { table };
  }

  /**
   * Seats a walk-in party (`POST .../seat { partySize }`): the only route
   * into the `seated` state, legal from `free` only. A merged child cannot
   * be seated. Appends the history row, writes the `floor_table.seated`
   * activity row, and emits `floor.table.seated`.
   *
   * Returns null when the table does not exist in this workspace.
   */
  async seatTable(props: SeatTableProps): Promise<UpdateTableResponse> {
    const { table: existing } = await this.getTableById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { table: null };
    }

    if (existing.mergedIntoId) {
      throw new ConflictError("a merged table cannot be seated");
    }

    if (existing.state !== "free") {
      throw new ConflictError(
        `illegal table state transition from "${existing.state}" to "seated"`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { table: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const reason = props.reason ?? `party of ${props.partySize}`;

    const { table, event } = await this.db.transaction(async (tx) => {
      const [table] = await tx
        .update(tables)
        .set({ state: "seated" })
        .where(and(eq(tables.id, props.id), eq(tables.workspaceId, props.workspaceId)))
        .returning();

      if (!table) {
        throw new InternalError("table seat returned no row");
      }

      await tx.insert(tableStateHistory).values({
        tableId: table.id,
        fromState: existing.state,
        toState: "seated",
        reason,
        actorUserId: props.userId,
      });

      await new ActivityLogger(tx).recordChange(tableActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "seated",
        entityId: table.id,
        before: existing,
        after: table,
        summary: `${actorLabel} seated table "${table.name}" (${reason})`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.table.seated",
        payload: { tableId: table.id },
        actorUserId: props.userId,
      });

      return { table, event };
    });

    dispatchDomainEvent(event);

    return { table };
  }

  /**
   * Merges child tables into a parent: the children's `merged_into_id`
   * points at the parent and they disappear from the grid. Children must
   * be free, active, unmerged, and must not carry their own merged
   * children; the parent must not be a merged child itself. History rows
   * record the structural change for each child, and `floor.table.merged`
   * events fire per child.
   *
   * Returns the untouched parent row, or null when the parent does not
   * exist in this workspace.
   */
  async mergeTables(props: MergeTablesProps): Promise<UpdateTableResponse> {
    const { table: parent } = await this.getTableById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!parent) {
      return { table: null };
    }

    const childIds = [...new Set(props.childTableIds)];

    if (childIds.includes(parent.id)) {
      throw new ConflictError("a table cannot be merged into itself");
    }

    if (parent.mergedIntoId) {
      throw new ConflictError(
        "a merged table cannot accept further tables; split it out first",
      );
    }

    if (!parent.isActive) {
      throw new ConflictError("an archived table cannot accept merges");
    }

    const childRows = await this.db
      .select()
      .from(tables)
      .where(
        and(eq(tables.workspaceId, props.workspaceId), inArray(tables.id, childIds)),
      );

    if (childRows.length !== childIds.length) {
      throw new ConflictError(
        "every merged table must exist in this workspace",
      );
    }

    const illegalChild = childRows.find(
      (child) =>
        child.mergedIntoId !== null ||
        child.state !== "free" ||
        !child.isActive,
    );

    if (illegalChild) {
      throw new ConflictError(
        "only free, active, unmerged tables can be merged into another table",
      );
    }

    const nestedChildren = await this.db
      .select({ id: tables.id })
      .from(tables)
      .where(inArray(tables.mergedIntoId, childIds))
      .limit(1);

    if (nestedChildren.length > 0) {
      throw new ConflictError(
        "a table with tables merged into it cannot be merged into another table; split first",
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { table: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { tables: mergedChildren, events } = await this.db.transaction(
      async (tx) => {
        const results: Table[] = [];
        const events: Awaited<ReturnType<EventLogger["record"]>>[] = [];

        for (const child of childRows) {
          const [merged] = await tx
            .update(tables)
            .set({ mergedIntoId: parent.id })
            .where(
              and(
                eq(tables.id, child.id),
                eq(tables.workspaceId, props.workspaceId),
              ),
            )
            .returning();

          if (!merged) {
            throw new InternalError("table merge returned no row");
          }

          await tx.insert(tableStateHistory).values({
            tableId: child.id,
            fromState: child.state,
            toState: child.state,
            reason: `merged into "${parent.name}"`,
            actorUserId: props.userId,
          });

          await new ActivityLogger(tx).recordChange(tableActivity, {
            organizationId,
            workspaceId: props.workspaceId,
            actor: { userId: props.userId, label: actorLabel },
            action: "merged",
            entityId: child.id,
            before: child,
            after: merged,
            summary: `${actorLabel} merged table "${child.name}" into "${parent.name}"`,
          });

          const event = await new EventLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            type: "floor.table.merged",
            payload: { tableId: child.id, parentId: parent.id },
            actorUserId: props.userId,
          });

          results.push(merged);
          events.push(event);
        }

        return { tables: results, events };
      },
    );

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { table: parent };
  }

  /**
   * Splits a merge parent: clears `merged_into_id` on every child pointing
   * at it, restoring them to the grid. A parent with nothing merged into
   * it raises `ConflictError`. History rows record the structural change
   * for each child, and `floor.table.split` events fire per child.
   *
   * Returns the untouched parent row, or null when the parent does not
   * exist in this workspace.
   */
  async splitTable(props: SplitTableProps): Promise<UpdateTableResponse> {
    const { table: parent } = await this.getTableById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!parent) {
      return { table: null };
    }

    const childRows = await this.db
      .select()
      .from(tables)
      .where(
        and(
          eq(tables.workspaceId, props.workspaceId),
          eq(tables.mergedIntoId, parent.id),
        ),
      );

    if (childRows.length === 0) {
      throw new ConflictError("no tables are merged into this table");
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { table: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { tables: splitChildren, events } = await this.db.transaction(
      async (tx) => {
        const results: Table[] = [];
        const events: Awaited<ReturnType<EventLogger["record"]>>[] = [];

        for (const child of childRows) {
          const [split] = await tx
            .update(tables)
            .set({ mergedIntoId: null })
            .where(
              and(
                eq(tables.id, child.id),
                eq(tables.workspaceId, props.workspaceId),
              ),
            )
            .returning();

          if (!split) {
            throw new InternalError("table split returned no row");
          }

          await tx.insert(tableStateHistory).values({
            tableId: child.id,
            fromState: child.state,
            toState: child.state,
            reason: `split from "${parent.name}"`,
            actorUserId: props.userId,
          });

          await new ActivityLogger(tx).recordChange(tableActivity, {
            organizationId,
            workspaceId: props.workspaceId,
            actor: { userId: props.userId, label: actorLabel },
            action: "split",
            entityId: child.id,
            before: child,
            after: split,
            summary: `${actorLabel} split table "${child.name}" from "${parent.name}"`,
          });

          const event = await new EventLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            type: "floor.table.split",
            payload: { tableId: child.id, parentId: parent.id },
            actorUserId: props.userId,
          });

          results.push(split);
          events.push(event);
        }

        return { tables: results, events };
      },
    );

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { table: parent };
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

  private async sectionBelongsToWorkspace(sectionId: string, workspaceId: string) {
    const [section] = await this.db
      .select({ id: sections.id })
      .from(sections)
      .where(and(eq(sections.id, sectionId), eq(sections.workspaceId, workspaceId)))
      .limit(1);

    return section !== undefined;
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
  TableState,
  GetTablesProps,
  GetTablesFilters,
  GetTablesResponse,
  GetTableByIdProps,
  GetTableByIdResponse,
  GetTableStateHistoryProps,
  GetTableStateHistoryResponse,
  GetFloorGridProps,
  GetFloorGridResponse,
  CreateTableInput,
  CreateTableProps,
  CreateTableResponse,
  UpdateTableInput,
  UpdateTableProps,
  UpdateTableResponse,
  DeleteTableProps,
  SaveLayoutInput,
  SaveLayoutProps,
  SaveLayoutResponse,
  TransitionTableStateInput,
  TransitionTableStateProps,
  SeatTableInput,
  SeatTableProps,
  MergeTablesInput,
  MergeTablesProps,
  SplitTableProps,
};
export {
  legalTableTransitions,
  createTableSchema,
  createTableResponseSchema,
  updateTableSchema,
  updateTableResponseSchema,
  getTablesFiltersSchema,
  getTablesResponseSchema,
  getTableByIdResponseSchema,
  getTableStateHistoryResponseSchema,
  getFloorGridResponseSchema,
  saveLayoutSchema,
  saveLayoutResponseSchema,
  transitionTableStateSchema,
  seatTableSchema,
  mergeTablesSchema,
  TablesService,
};
