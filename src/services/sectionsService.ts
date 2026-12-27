import { z } from "@hono/zod-openapi";
import { and, asc, eq, max } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { sections, selectSectionSchema, type Section } from "../db/schemas/sections";
import { workspaces } from "../db/schemas/workspaces";
import { sectionActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const createSectionSchema = z.object({
  name: z.string().min(1).max(100),
  position: z.number().int().min(0).optional(),
});

type CreateSectionInput = z.infer<typeof createSectionSchema>;

type CreateSectionProps = CreateSectionInput & {
  workspaceId: string;
  userId: string;
};

const createSectionResponseSchema = z.object({
  section: selectSectionSchema.nullable(),
});

type CreateSectionResponse = z.infer<typeof createSectionResponseSchema>;

const updateSectionSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  position: z.number().int().min(0).optional(),
});

type UpdateSectionInput = z.infer<typeof updateSectionSchema>;

type UpdateSectionProps = UpdateSectionInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateSectionResponseSchema = z.object({
  section: selectSectionSchema.nullable(),
});

type UpdateSectionResponse = z.infer<typeof updateSectionResponseSchema>;

const getSectionsFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetSectionsFilters = z.infer<typeof getSectionsFiltersSchema>;

type GetSectionsProps = {
  filters: GetSectionsFilters;
};

const getSectionsResponseSchema = z.object({
  sections: z.array(selectSectionSchema),
});

type GetSectionsResponse = z.infer<typeof getSectionsResponseSchema>;

type GetSectionByIdProps = {
  id: string;
  workspaceId: string;
};

const getSectionByIdResponseSchema = z.object({
  section: selectSectionSchema.nullable(),
});

type GetSectionByIdResponse = z.infer<typeof getSectionByIdResponseSchema>;

const reorderSectionsSchema = z.object({
  sectionIds: z.array(z.uuid()).min(1),
});

type ReorderSectionsInput = z.infer<typeof reorderSectionsSchema>;

type ReorderSectionsProps = ReorderSectionsInput & {
  workspaceId: string;
  userId: string;
};

const reorderSectionsResponseSchema = z.object({
  sections: z.array(selectSectionSchema),
});

type ReorderSectionsResponse = z.infer<typeof reorderSectionsResponseSchema>;

type DeleteSectionProps = GetSectionByIdProps & { userId: string };

/**
 * Data access service for floor sections — the named groupings of the
 * dining room the floor grid renders (docs/plan/03-floor.md).
 *
 * Every query is scoped by `workspaceId`; permissions are enforced by the
 * route layer. Deletion is an archive (`is_active = false`): tables keep
 * their section assignment and the feed stays readable. Accepts either the
 * shared db instance or a transaction executor, so the same service can be
 * reused inside `db.transaction(...)` blocks.
 */
class SectionsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every section of the workspace (archived ones included),
   * position first (oldest created breaks ties).
   */
  async getSections(props: GetSectionsProps): Promise<GetSectionsResponse> {
    const rows = await this.db
      .select()
      .from(sections)
      .where(eq(sections.workspaceId, props.filters.workspaceId))
      .orderBy(asc(sections.position), asc(sections.createdAt));

    return { sections: rows };
  }

  /**
   * Returns a single section scoped to the workspace, or null when the id
   * is unknown or belongs to another workspace.
   */
  async getSectionById(
    props: GetSectionByIdProps,
  ): Promise<GetSectionByIdResponse> {
    const [section] = await this.db
      .select()
      .from(sections)
      .where(
        and(eq(sections.id, props.id), eq(sections.workspaceId, props.workspaceId)),
      )
      .limit(1);

    return { section: section ?? null };
  }

  /**
   * Creates a section in the workspace, appended to the end of the current
   * order (max position + 1) unless a position is supplied. A name already
   * used in the workspace raises `ConflictError`. A `floor_section.created`
   * activity row and a `floor.section.created` event are written on the
   * same transaction.
   *
   * Returns null when the workspace does not exist.
   */
  async createSection(
    props: CreateSectionProps,
  ): Promise<CreateSectionResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { section: null };
    }

    let position = props.position;
    if (position === undefined) {
      const [maxRow] = await this.db
        .select({ maxPosition: max(sections.position) })
        .from(sections)
        .where(eq(sections.workspaceId, props.workspaceId));

      position = (maxRow?.maxPosition ?? -1) + 1;
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { section, event } = await this.db.transaction(async (tx) => {
        const [section] = await tx
          .insert(sections)
          .values({
            workspaceId: props.workspaceId,
            name: props.name,
            position,
          })
          .returning();

        if (!section) {
          throw new InternalError("section insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(sectionActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: section.id,
          after: section,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "floor.section.created",
          payload: { sectionId: section.id },
          actorUserId: props.userId,
        });

        return { section, event };
      });

      dispatchDomainEvent(event);

      return { section };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("section name already exists in this workspace");
      }

      throw error;
    }
  }

  /**
   * Updates a section's name and/or position scoped to the workspace. A
   * no-change request returns the current row without writing an audit row.
   * A name already used by another section raises `ConflictError`. A
   * `floor_section.updated` activity row with the field-level diff and a
   * `floor.section.updated` event are written on the same transaction.
   *
   * Returns null when the section does not exist in this workspace.
   */
  async updateSection(
    props: UpdateSectionProps,
  ): Promise<UpdateSectionResponse> {
    const { section: existing } = await this.getSectionById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { section: null };
    }

    const name = props.name ?? existing.name;
    const position = props.position ?? existing.position;

    if (name === existing.name && position === existing.position) {
      return { section: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { section: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { section, event } = await this.db.transaction(async (tx) => {
        const [section] = await tx
          .update(sections)
          .set({ name, position })
          .where(
            and(
              eq(sections.id, props.id),
              eq(sections.workspaceId, props.workspaceId),
            ),
          )
          .returning();

        if (!section) {
          throw new InternalError("section update returned no row");
        }

        await new ActivityLogger(tx).recordChange(sectionActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: section.id,
          before: existing,
          after: section,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "floor.section.updated",
          payload: { sectionId: section.id },
          actorUserId: props.userId,
        });

        return { section, event };
      });

      dispatchDomainEvent(event);

      return { section };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("section name already exists in this workspace");
      }

      throw error;
    }
  }

  /**
   * Rewrites the positions of the workspace's sections from a full ordered
   * id list — the client sends every section id exactly once, in display
   * order, and positions become 0..n-1. A list that does not match the
   * workspace's current sections (stale view, foreign id, duplicate) raises
   * `ConflictError`, so a reorder never silently drops or resurrects rows.
   *
   * Each section whose position actually changed writes a
   * `floor_section.updated` activity row (diff on `position`) and a
   * `floor.section.updated` event on the same transaction. Returns the
   * sections in the new order.
   */
  async reorderSections(
    props: ReorderSectionsProps,
  ): Promise<ReorderSectionsResponse> {
    const { sections: existing } = await this.getSections({
      filters: { workspaceId: props.workspaceId },
    });

    const existingIds = new Set(existing.map((section) => section.id));
    const requestedIds = new Set(props.sectionIds);

    const isSameSet =
      existing.length === props.sectionIds.length &&
      props.sectionIds.every((id) => existingIds.has(id)) &&
      existing.every((section) => requestedIds.has(section.id));

    if (!isSameSet) {
      throw new ConflictError(
        "section ids do not match the workspace's sections",
      );
    }

    if (existing.length === 0) {
      return { sections: [] };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { sections: [] };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const targetPositions = new Map(
      props.sectionIds.map((id, index) => [id, index] as const),
    );

    const { sections: reordered, events } = await this.db.transaction(async (tx) => {
      const updatedById = new Map<string, Section>();
      const events: Array<Awaited<ReturnType<EventLogger["record"]>>> = [];

      for (const section of existing) {
        const nextPosition = targetPositions.get(section.id) ?? -1;

        if (nextPosition === section.position) {
          updatedById.set(section.id, section);
          continue;
        }

        const [updated] = await tx
          .update(sections)
          .set({ position: nextPosition })
          .where(eq(sections.id, section.id))
          .returning();

        if (!updated) {
          throw new InternalError("section reorder returned no row");
        }

        await new ActivityLogger(tx).recordChange(sectionActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: updated.id,
          before: section,
          after: updated,
          summary: `${actorLabel} reordered section "${updated.name}"`,
        });

        events.push(
          await new EventLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            type: "floor.section.updated",
            payload: { sectionId: updated.id },
            actorUserId: props.userId,
          }),
        );

        updatedById.set(updated.id, updated);
      }

      const rows = props.sectionIds
        .map((id) => updatedById.get(id))
        .filter((section) => section !== undefined);

      return { sections: rows, events };
    });

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { sections: reordered };
  }

  /**
   * Archives a section (`is_active = false`) scoped to the workspace —
   * tables keep their assignment through the FK. An archived section is
   * already archived, the current row is returned without a new audit row.
   * A `floor_section.archived` activity row and a `floor.section.archived`
   * event are written on the same transaction.
   *
   * Returns null when the section does not exist in this workspace.
   */
  async deleteSection(
    props: DeleteSectionProps,
  ): Promise<UpdateSectionResponse> {
    const { section: existing } = await this.getSectionById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { section: null };
    }

    if (!existing.isActive) {
      return { section: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { section: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { section, event } = await this.db.transaction(async (tx) => {
      const [section] = await tx
        .update(sections)
        .set({ isActive: false })
        .where(
          and(
            eq(sections.id, props.id),
            eq(sections.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!section) {
        throw new InternalError("section archive returned no row");
      }

      await new ActivityLogger(tx).recordChange(sectionActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "archived",
        entityId: section.id,
        before: existing,
        after: section,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.section.archived",
        payload: { sectionId: section.id },
        actorUserId: props.userId,
      });

      return { section, event };
    });

    dispatchDomainEvent(event);

    return { section };
  }

  /**
   * Restores an archived section (`is_active = true`) scoped to the
   * workspace — the un-archive edge of `deleteSection`. Already-active
   * sections return the current row without a new audit row. A
   * `floor_section.restored` activity row and a `floor.section.restored`
   * event are written on the same transaction. The restore cannot hit the
   * name unique index: the archived row still owns its name (the index is
   * unconditional on `(workspace_id, name)`).
   *
   * Returns null when the section does not exist in this workspace.
   */
  async restoreSection(
    props: DeleteSectionProps,
  ): Promise<UpdateSectionResponse> {
    const { section: existing } = await this.getSectionById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { section: null };
    }

    if (existing.isActive) {
      return { section: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { section: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { section, event } = await this.db.transaction(async (tx) => {
      const [section] = await tx
        .update(sections)
        .set({ isActive: true })
        .where(
          and(
            eq(sections.id, props.id),
            eq(sections.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!section) {
        throw new InternalError("section restore returned no row");
      }

      await new ActivityLogger(tx).recordChange(sectionActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "restored",
        entityId: section.id,
        before: existing,
        after: section,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "floor.section.restored",
        payload: { sectionId: section.id },
        actorUserId: props.userId,
      });

      return { section, event };
    });

    dispatchDomainEvent(event);

    return { section };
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
  GetSectionsProps,
  GetSectionsFilters,
  GetSectionsResponse,
  GetSectionByIdProps,
  GetSectionByIdResponse,
  CreateSectionInput,
  CreateSectionProps,
  CreateSectionResponse,
  UpdateSectionInput,
  UpdateSectionProps,
  UpdateSectionResponse,
  ReorderSectionsInput,
  ReorderSectionsProps,
  ReorderSectionsResponse,
};
export {
  createSectionSchema,
  createSectionResponseSchema,
  updateSectionSchema,
  updateSectionResponseSchema,
  reorderSectionsSchema,
  reorderSectionsResponseSchema,
  getSectionsFiltersSchema,
  getSectionsResponseSchema,
  getSectionByIdResponseSchema,
  SectionsService,
};
