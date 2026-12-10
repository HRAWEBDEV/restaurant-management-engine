import { z } from "@hono/zod-openapi";
import { and, asc, eq, max } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { sections, selectSectionSchema } from "../db/schemas/sections";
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
};
export {
  createSectionSchema,
  createSectionResponseSchema,
  updateSectionSchema,
  updateSectionResponseSchema,
  getSectionsFiltersSchema,
  getSectionsResponseSchema,
  getSectionByIdResponseSchema,
  SectionsService,
};
