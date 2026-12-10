import { z } from "@hono/zod-openapi";
import { and, asc, eq, max } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  modifierGroupNesting,
  selectModifierGroupNestingSchema,
} from "../db/schemas/modifierGroupNesting";
import {
  modifierGroups,
  selectModifierGroupSchema,
} from "../db/schemas/modifierGroups";
import {
  modifiers,
  selectModifierSchema,
} from "../db/schemas/modifiers";
import { workspaces } from "../db/schemas/workspaces";
import {
  modifierActivity,
  modifierGroupActivity,
} from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

/** Max groups in one nesting chain, root included (plan Phase 1 decision). */
const MAX_NESTING_DEPTH = 3;

const createModifierGroupSchema = z.object({
  name: z.string().min(1).max(100),
  // At least this many modifiers must be selected; min > 0 makes the group
  // required (derived, never stored).
  minSelects: z.number().int().min(0).optional(),
  // At most this many; null = unlimited.
  maxSelects: z.number().int().min(0).nullable().optional(),
});

type CreateModifierGroupInput = z.infer<typeof createModifierGroupSchema>;

type CreateModifierGroupProps = CreateModifierGroupInput & {
  workspaceId: string;
  userId: string;
};

const createModifierGroupResponseSchema = z.object({
  modifierGroup: selectModifierGroupSchema.nullable(),
});

type CreateModifierGroupResponse = z.infer<
  typeof createModifierGroupResponseSchema
>;

const updateModifierGroupSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  minSelects: z.number().int().min(0).optional(),
  maxSelects: z.number().int().min(0).nullable().optional(),
  isActive: z.boolean().optional(),
});

type UpdateModifierGroupInput = z.infer<typeof updateModifierGroupSchema>;

type UpdateModifierGroupProps = UpdateModifierGroupInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateModifierGroupResponseSchema = z.object({
  modifierGroup: selectModifierGroupSchema.nullable(),
});

type UpdateModifierGroupResponse = z.infer<
  typeof updateModifierGroupResponseSchema
>;

const getModifierGroupsFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetModifierGroupsFilters = z.infer<
  typeof getModifierGroupsFiltersSchema
>;

type GetModifierGroupsProps = {
  filters: GetModifierGroupsFilters;
};

const getModifierGroupsResponseSchema = z.object({
  modifierGroups: z.array(selectModifierGroupSchema),
});

type GetModifierGroupsResponse = z.infer<
  typeof getModifierGroupsResponseSchema
>;

type GetModifierGroupByIdProps = {
  id: string;
  workspaceId: string;
};

const getModifierGroupByIdResponseSchema = z.object({
  modifierGroup: selectModifierGroupSchema.nullable(),
});

type GetModifierGroupByIdResponse = z.infer<
  typeof getModifierGroupByIdResponseSchema
>;

const createModifierSchema = z.object({
  name: z.string().min(1).max(100),
  // Signed integer minor units applied additively at resolution time —
  // negative deltas are legal; the resolved price clamps there, never here.
  priceDelta: z.number().int().openapi({ example: 100 }),
});

type CreateModifierInput = z.infer<typeof createModifierSchema>;

type CreateModifierProps = CreateModifierInput & {
  modifierGroupId: string;
  workspaceId: string;
  userId: string;
};

const createModifierResponseSchema = z.object({
  modifier: selectModifierSchema.nullable(),
});

type CreateModifierResponse = z.infer<typeof createModifierResponseSchema>;

const updateModifierSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  priceDelta: z.number().int().optional().openapi({ example: 200 }),
  isActive: z.boolean().optional(),
});

type UpdateModifierInput = z.infer<typeof updateModifierSchema>;

type UpdateModifierProps = UpdateModifierInput & {
  modifierGroupId: string;
  modifierId: string;
  workspaceId: string;
  userId: string;
};

const updateModifierResponseSchema = z.object({
  modifier: selectModifierSchema.nullable(),
});

type UpdateModifierResponse = z.infer<typeof updateModifierResponseSchema>;

type GetModifiersProps = {
  modifierGroupId: string;
  workspaceId: string;
};

const getModifiersResponseSchema = z.object({
  modifiers: z.array(selectModifierSchema),
});

type GetModifiersResponse = z.infer<typeof getModifiersResponseSchema>;

const attachChildGroupSchema = z.object({
  childGroupId: z.uuid(),
});

type AttachChildGroupProps = z.infer<typeof attachChildGroupSchema> & {
  parentGroupId: string;
  workspaceId: string;
  userId: string;
};

const attachChildGroupResponseSchema = z.object({
  nesting: selectModifierGroupNestingSchema.nullable(),
});

type AttachChildGroupResponse = z.infer<typeof attachChildGroupResponseSchema>;

type GetChildrenProps = {
  parentGroupId: string;
  workspaceId: string;
};

const getChildrenResponseSchema = z.object({
  children: z.array(
    z.object({
      nesting: selectModifierGroupNestingSchema,
      group: selectModifierGroupSchema,
    }),
  ),
});

type GetChildrenResponse = z.infer<typeof getChildrenResponseSchema>;

type DetachChildGroupProps = {
  parentGroupId: string;
  childGroupId: string;
  workspaceId: string;
  userId: string;
};

type NestingEdge = {
  parentGroupId: string;
  childGroupId: string;
};

/** Whether `targetId` is reachable from `fromId` following parent -> child edges. */
function reachesViaNesting(
  edges: NestingEdge[],
  fromId: string,
  targetId: string,
): boolean {
  for (const edge of edges) {
    if (edge.parentGroupId !== fromId) {
      continue;
    }

    if (edge.childGroupId === targetId) {
      return true;
    }

    if (reachesViaNesting(edges, edge.childGroupId, targetId)) {
      return true;
    }
  }

  return false;
}

/** Longest chain of groups strictly below `groupId` (0 when it has no children). */
function longestDescendantChain(
  edges: NestingEdge[],
  groupId: string,
): number {
  let best = 0;

  for (const edge of edges) {
    if (edge.parentGroupId === groupId) {
      best = Math.max(
        best,
        1 + longestDescendantChain(edges, edge.childGroupId),
      );
    }
  }

  return best;
}

/** Longest chain of groups strictly above `groupId` (0 when it has no parents). */
function longestAncestorChain(edges: NestingEdge[], groupId: string): number {
  let best = 0;

  for (const edge of edges) {
    if (edge.childGroupId === groupId) {
      best = Math.max(
        best,
        1 + longestAncestorChain(edges, edge.parentGroupId),
      );
    }
  }

  return best;
}

/** Rejects min > max (null max = unlimited). */
function assertSelectionRules(
  minSelects: number,
  maxSelects: number | null,
): void {
  if (maxSelects !== null && minSelects > maxSelects) {
    throw new ConflictError(
      "minSelects cannot exceed maxSelects; use a null maxSelects for unlimited",
    );
  }
}

/**
 * Data access service for modifier groups — the named, rule-constrained
 * choice sets of the catalog ("Toppings: pick up to 5") — their modifier
 * options, and the nesting graph between groups.
 *
 * Every query is scoped by `workspaceId`; permissions are enforced by the
 * route layer. Deletion is archiving (`is_active = false`), for groups and
 * modifiers alike, so rows stay referenceable by future orders. Nesting is
 * guarded on write: a group cannot nest itself, cycles are rejected, and
 * chains stay at or below three groups — keeping resolution tractable.
 * Accepts either the shared db instance or a transaction executor, so the
 * same service can be reused inside `db.transaction(...)` blocks.
 */
class ModifierGroupsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every group of the workspace, oldest created first. Archived
   * groups are included — this is the back-office read; the composite menu
   * read filters by `is_active`.
   */
  async getModifierGroups(
    props: GetModifierGroupsProps,
  ): Promise<GetModifierGroupsResponse> {
    const modifierGroupsRows = await this.db
      .select()
      .from(modifierGroups)
      .where(eq(modifierGroups.workspaceId, props.filters.workspaceId))
      .orderBy(asc(modifierGroups.createdAt));

    return { modifierGroups: modifierGroupsRows };
  }

  /**
   * Returns a single group scoped to the workspace, or null when the id is
   * unknown or belongs to another workspace.
   */
  async getModifierGroupById(
    props: GetModifierGroupByIdProps,
  ): Promise<GetModifierGroupByIdResponse> {
    const [modifierGroup] = await this.db
      .select()
      .from(modifierGroups)
      .where(
        and(
          eq(modifierGroups.id, props.id),
          eq(modifierGroups.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return { modifierGroup: modifierGroup ?? null };
  }

  /**
   * Creates a group in the workspace. `minSelects > 0` makes the group
   * required (derived); `maxSelects` null means unlimited; min > max raises
   * `ConflictError`, as does a name already used in the workspace. A
   * `modifier_group.created` activity row and a notification-only event row
   * are written on the same transaction.
   *
   * Returns null when the workspace does not exist.
   */
  async createModifierGroup(
    props: CreateModifierGroupProps,
  ): Promise<CreateModifierGroupResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { modifierGroup: null };
    }

    const minSelects = props.minSelects ?? 0;
    const maxSelects = props.maxSelects ?? null;
    assertSelectionRules(minSelects, maxSelects);

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { modifierGroup, event } = await this.db.transaction(async (tx) => {
        const [modifierGroup] = await tx
          .insert(modifierGroups)
          .values({
            workspaceId: props.workspaceId,
            name: props.name,
            minSelects,
            maxSelects,
          })
          .returning();

        if (!modifierGroup) {
          throw new InternalError("modifier group insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(modifierGroupActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: modifierGroup.id,
          after: modifierGroup,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.modifier_group.created",
          payload: { modifierGroupId: modifierGroup.id },
          actorUserId: props.userId,
        });

        return { modifierGroup, event };
      });

      dispatchDomainEvent(event);

      return { modifierGroup };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "modifier group name already exists in this workspace",
        );
      }

      throw error;
    }
  }

  /**
   * Updates a group's name, selection rules, and/or active flag scoped to
   * the workspace. The merged rules must keep `minSelects <= maxSelects`,
   * otherwise `ConflictError`. A no-change request returns the current row
   * without writing an audit row. A name already used by another group of
   * the workspace raises `ConflictError`. A `modifier_group.updated` activity
   * row with the field-level diff is written on the same transaction.
   *
   * Returns null when the group does not exist in this workspace.
   */
  async updateModifierGroup(
    props: UpdateModifierGroupProps,
  ): Promise<UpdateModifierGroupResponse> {
    const { modifierGroup: existing } = await this.getModifierGroupById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { modifierGroup: null };
    }

    const values: Partial<typeof modifierGroups.$inferInsert> = {};

    if (props.name !== undefined && props.name !== existing.name) {
      values.name = props.name;
    }

    if (
      props.minSelects !== undefined &&
      props.minSelects !== existing.minSelects
    ) {
      values.minSelects = props.minSelects;
    }

    if (
      props.maxSelects !== undefined &&
      props.maxSelects !== existing.maxSelects
    ) {
      values.maxSelects = props.maxSelects;
    }

    if (props.isActive !== undefined && props.isActive !== existing.isActive) {
      values.isActive = props.isActive;
    }

    if (Object.keys(values).length === 0) {
      return { modifierGroup: existing };
    }

    assertSelectionRules(
      values.minSelects ?? existing.minSelects,
      values.maxSelects !== undefined
        ? values.maxSelects
        : existing.maxSelects,
    );

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { modifierGroup: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { modifierGroup, event } = await this.db.transaction(async (tx) => {
        const [modifierGroup] = await tx
          .update(modifierGroups)
          .set(values)
          .where(
            and(
              eq(modifierGroups.id, props.id),
              eq(modifierGroups.workspaceId, props.workspaceId),
            ),
          )
          .returning();

        if (!modifierGroup) {
          throw new InternalError("modifier group update returned no row");
        }

        await new ActivityLogger(tx).recordChange(modifierGroupActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: modifierGroup.id,
          before: existing,
          after: modifierGroup,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.modifier_group.updated",
          payload: { modifierGroupId: modifierGroup.id },
          actorUserId: props.userId,
        });

        return { modifierGroup, event };
      });

      dispatchDomainEvent(event);

      return { modifierGroup };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "modifier group name already exists in this workspace",
        );
      }

      throw error;
    }
  }

  /**
   * Archives a group (`is_active = false`) instead of deleting it —
   * attachments and nesting edges stay in place, and the composite menu read
   * skips inactive groups. Archiving an already archived group returns the
   * current row without writing an audit row.
   *
   * Returns null when the group does not exist in this workspace.
   */
  async archiveModifierGroup(
    props: GetModifierGroupByIdProps & { userId: string },
  ): Promise<UpdateModifierGroupResponse> {
    const { modifierGroup: existing } = await this.getModifierGroupById(props);

    if (!existing) {
      return { modifierGroup: null };
    }

    if (!existing.isActive) {
      return { modifierGroup: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { modifierGroup: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { modifierGroup, event } = await this.db.transaction(async (tx) => {
      const [modifierGroup] = await tx
        .update(modifierGroups)
        .set({ isActive: false })
        .where(
          and(
            eq(modifierGroups.id, props.id),
            eq(modifierGroups.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!modifierGroup) {
        throw new InternalError("modifier group archive returned no row");
      }

      await new ActivityLogger(tx).recordChange(modifierGroupActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "archived",
        entityId: modifierGroup.id,
        before: existing,
        after: modifierGroup,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.modifier_group.archived",
        payload: { modifierGroupId: modifierGroup.id },
        actorUserId: props.userId,
      });

      return { modifierGroup, event };
    });

    dispatchDomainEvent(event);

    return { modifierGroup };
  }

  /**
   * Returns every modifier of the group, position first (oldest created
   * breaks ties), archived ones included — the back-office read; the
   * composite menu read filters by `is_active`. Returns null when the group
   * does not exist in this workspace.
   */
  async getModifiers(
    props: GetModifiersProps,
  ): Promise<GetModifiersResponse | null> {
    const scoped = await this.getScopedGroup(props);

    if (!scoped) {
      return null;
    }

    const modifierRows = await this.db
      .select()
      .from(modifiers)
      .where(eq(modifiers.modifierGroupId, props.modifierGroupId))
      .orderBy(asc(modifiers.position), asc(modifiers.createdAt));

    return { modifiers: modifierRows };
  }

  /**
   * Creates a modifier on the group, appended to the end of its order (max
   * position + 1). `priceDelta` is a signed integer in minor units;
   * negatives are legal. A name already used in the group raises
   * `ConflictError`. A `modifier.created` activity row and a
   * notification-only event row (payload keyed by group and modifier) are
   * written on the same transaction.
   *
   * Returns null when the group does not exist in this workspace.
   */
  async createModifier(
    props: CreateModifierProps,
  ): Promise<CreateModifierResponse> {
    const scoped = await this.getScopedGroup(props);

    if (!scoped) {
      return { modifier: null };
    }

    const [maxRow] = await this.db
      .select({ maxPosition: max(modifiers.position) })
      .from(modifiers)
      .where(eq(modifiers.modifierGroupId, props.modifierGroupId));

    const position = (maxRow?.maxPosition ?? -1) + 1;
    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { modifier, event } = await this.db.transaction(async (tx) => {
        const [modifier] = await tx
          .insert(modifiers)
          .values({
            modifierGroupId: props.modifierGroupId,
            name: props.name,
            priceDelta: props.priceDelta,
            position,
          })
          .returning();

        if (!modifier) {
          throw new InternalError("modifier insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(modifierActivity, {
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: modifier.id,
          after: modifier,
        });

        const event = await new EventLogger(tx).record({
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.modifier.created",
          payload: {
            modifierGroupId: props.modifierGroupId,
            modifierId: modifier.id,
          },
          actorUserId: props.userId,
        });

        return { modifier, event };
      });

      dispatchDomainEvent(event);

      return { modifier };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "modifier name already exists in this group",
        );
      }

      throw error;
    }
  }

  /**
   * Updates a modifier's name, price delta, and/or active flag scoped to the
   * group's workspace. A no-change request returns the current row without
   * writing an audit row. A name already used by another modifier of the
   * group raises `ConflictError`. A `modifier.updated` activity row with the
   * field-level diff is written on the same transaction.
   *
   * Returns null when the group or the modifier does not exist in this scope.
   */
  async updateModifier(
    props: UpdateModifierProps,
  ): Promise<UpdateModifierResponse> {
    const scoped = await this.getScopedGroup(props);

    if (!scoped) {
      return { modifier: null };
    }

    const { modifier: existing } = await this.getModifierById(props);

    if (!existing) {
      return { modifier: null };
    }

    const values: Partial<typeof modifiers.$inferInsert> = {};

    if (props.name !== undefined && props.name !== existing.name) {
      values.name = props.name;
    }

    if (
      props.priceDelta !== undefined &&
      props.priceDelta !== existing.priceDelta
    ) {
      values.priceDelta = props.priceDelta;
    }

    if (props.isActive !== undefined && props.isActive !== existing.isActive) {
      values.isActive = props.isActive;
    }

    if (Object.keys(values).length === 0) {
      return { modifier: existing };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { modifier, event } = await this.db.transaction(async (tx) => {
        const [modifier] = await tx
          .update(modifiers)
          .set(values)
          .where(
            and(
              eq(modifiers.id, props.modifierId),
              eq(modifiers.modifierGroupId, props.modifierGroupId),
            ),
          )
          .returning();

        if (!modifier) {
          throw new InternalError("modifier update returned no row");
        }

        await new ActivityLogger(tx).recordChange(modifierActivity, {
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: modifier.id,
          before: existing,
          after: modifier,
        });

        const event = await new EventLogger(tx).record({
          organizationId: scoped.organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.modifier.updated",
          payload: {
            modifierGroupId: props.modifierGroupId,
            modifierId: modifier.id,
          },
          actorUserId: props.userId,
        });

        return { modifier, event };
      });

      dispatchDomainEvent(event);

      return { modifier };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "modifier name already exists in this group",
        );
      }

      throw error;
    }
  }

  /**
   * Archives a modifier (`is_active = false`) instead of deleting it, so
   * rows stay referenceable by future orders. Archiving an already
   * archived modifier returns the current row without writing an audit row.
   *
   * Returns null when the group or the modifier does not exist in this scope.
   */
  async archiveModifier(
    props: Omit<UpdateModifierProps, keyof UpdateModifierInput> & {
      userId: string;
    },
  ): Promise<UpdateModifierResponse> {
    const scoped = await this.getScopedGroup(props);

    if (!scoped) {
      return { modifier: null };
    }

    const { modifier: existing } = await this.getModifierById(props);

    if (!existing) {
      return { modifier: null };
    }

    if (!existing.isActive) {
      return { modifier: existing };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { modifier, event } = await this.db.transaction(async (tx) => {
      const [modifier] = await tx
        .update(modifiers)
        .set({ isActive: false })
        .where(
          and(
            eq(modifiers.id, props.modifierId),
            eq(modifiers.modifierGroupId, props.modifierGroupId),
          ),
        )
        .returning();

      if (!modifier) {
        throw new InternalError("modifier archive returned no row");
      }

      await new ActivityLogger(tx).recordChange(modifierActivity, {
        organizationId: scoped.organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "archived",
        entityId: modifier.id,
        before: existing,
        after: modifier,
      });

      const event = await new EventLogger(tx).record({
        organizationId: scoped.organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.modifier.archived",
        payload: {
          modifierGroupId: props.modifierGroupId,
          modifierId: modifier.id,
        },
        actorUserId: props.userId,
      });

      return { modifier, event };
    });

    dispatchDomainEvent(event);

    return { modifier };
  }

  /**
   * Returns the group's nested children with their rows, position first
   * (oldest created breaks ties). Returns null when the parent group does
   * not exist in this workspace.
   */
  async getChildren(
    props: GetChildrenProps,
  ): Promise<GetChildrenResponse | null> {
    const scoped = await this.getScopedGroup({
      modifierGroupId: props.parentGroupId,
      workspaceId: props.workspaceId,
    });

    if (!scoped) {
      return null;
    }

    const rows = await this.db
      .select({ nesting: modifierGroupNesting, group: modifierGroups })
      .from(modifierGroupNesting)
      .innerJoin(
        modifierGroups,
        eq(modifierGroupNesting.childGroupId, modifierGroups.id),
      )
      .where(
        eq(modifierGroupNesting.parentGroupId, props.parentGroupId),
      )
      .orderBy(asc(modifierGroupNesting.position), asc(modifierGroupNesting.createdAt));

    return { children: rows };
  }

  /**
   * Nests `childGroupId` under the parent group — selecting the child's
   * modifiers reveals the sub-choice in the resolved tree. Guards on write:
   * a group cannot nest itself, cycles are rejected, chains stay at or
   * below three groups, and the same pair can only be nested once — each
   * violation raises `ConflictError`. A `modifier_group.nested` activity
   * row (entity: the child group, summary naming both sides) and a
   * notification-only event row (payload keyed by both groups) are written
   * on the same transaction.
   *
   * Returns null when either group does not exist in this workspace.
   */
  async attachChildGroup(
    props: AttachChildGroupProps,
  ): Promise<AttachChildGroupResponse> {
    const parent = await this.getScopedGroup({
      modifierGroupId: props.parentGroupId,
      workspaceId: props.workspaceId,
    });

    if (!parent) {
      return { nesting: null };
    }

    const child = await this.getScopedGroup({
      modifierGroupId: props.childGroupId,
      workspaceId: props.workspaceId,
    });

    if (!child) {
      return { nesting: null };
    }

    if (props.parentGroupId === props.childGroupId) {
      throw new ConflictError("a modifier group cannot nest itself");
    }

    // The workspace's existing edges decide the cycle and depth checks.
    // Both endpoints share the workspace (validated above), so every edge
    // of this graph belongs to it.
    const edges = await this.getWorkspaceNestingEdges(props.workspaceId);

    if (reachesViaNesting(edges, props.childGroupId, props.parentGroupId)) {
      throw new ConflictError(
        "nesting this group would create a cycle",
      );
    }

    // The new edge extends the longest chain above the parent and below
    // the child; together with the two endpoints that chain must stay
    // within the depth cap.
    const ancestors = longestAncestorChain(edges, props.parentGroupId);
    const descendants = longestDescendantChain(edges, props.childGroupId);

    if (ancestors + descendants + 2 > MAX_NESTING_DEPTH) {
      throw new ConflictError(
        `nesting chains are capped at ${MAX_NESTING_DEPTH} groups`,
      );
    }

    const [maxRow] = await this.db
      .select({ maxPosition: max(modifierGroupNesting.position) })
      .from(modifierGroupNesting)
      .where(
        eq(modifierGroupNesting.parentGroupId, props.parentGroupId),
      );

    const position = (maxRow?.maxPosition ?? -1) + 1;
    const organizationId = parent.organizationId;
    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { nesting, event } = await this.db.transaction(async (tx) => {
        const [nesting] = await tx
          .insert(modifierGroupNesting)
          .values({
            parentGroupId: props.parentGroupId,
            childGroupId: props.childGroupId,
            position,
          })
          .returning();

        if (!nesting) {
          throw new InternalError("modifier group nesting insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(modifierGroupActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "nested",
          entityId: props.childGroupId,
          summary: `${actorLabel} nested modifier group "${child.name}" under "${parent.name}"`,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "catalog.modifier_group.nested",
          payload: {
            parentGroupId: props.parentGroupId,
            childGroupId: props.childGroupId,
          },
          actorUserId: props.userId,
        });

        return { nesting, event };
      });

      dispatchDomainEvent(event);

      return { nesting };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "this group is already nested under the parent",
        );
      }

      throw error;
    }
  }

  /**
   * Removes a nesting edge. A `modifier_group.unnested` activity row (entity:
   * the child group, summary naming both sides) and a notification-only
   * event row are written on the same transaction.
   *
   * Returns null when the parent group or the nesting edge does not exist
   * in this scope.
   */
  async detachChildGroup(
    props: DetachChildGroupProps,
  ): Promise<AttachChildGroupResponse> {
    const parent = await this.getScopedGroup({
      modifierGroupId: props.parentGroupId,
      workspaceId: props.workspaceId,
    });

    if (!parent) {
      return { nesting: null };
    }

    const [existing] = await this.db
      .select()
      .from(modifierGroupNesting)
      .where(
        and(
          eq(modifierGroupNesting.parentGroupId, props.parentGroupId),
          eq(modifierGroupNesting.childGroupId, props.childGroupId),
        ),
      )
      .limit(1);

    if (!existing) {
      return { nesting: null };
    }

    const child = await this.getScopedGroup({
      modifierGroupId: props.childGroupId,
      workspaceId: props.workspaceId,
    });

    const organizationId = parent.organizationId;
    const actorLabel = await this.getActorLabel(props.userId);

    const { nesting, event } = await this.db.transaction(async (tx) => {
      const [nesting] = await tx
        .delete(modifierGroupNesting)
        .where(
          and(
            eq(modifierGroupNesting.parentGroupId, props.parentGroupId),
            eq(modifierGroupNesting.childGroupId, props.childGroupId),
          ),
        )
        .returning();

      if (!nesting) {
        throw new InternalError("modifier group nesting delete returned no row");
      }

      await new ActivityLogger(tx).recordChange(modifierGroupActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "unnested",
        entityId: props.childGroupId,
        summary: `${actorLabel} unnested modifier group "${child?.name ?? "unknown"}" from "${parent.name}"`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.modifier_group.unnested",
        payload: {
          parentGroupId: props.parentGroupId,
          childGroupId: props.childGroupId,
        },
        actorUserId: props.userId,
      });

      return { nesting, event };
    });

    dispatchDomainEvent(event);

    return { nesting };
  }

  /**
   * Returns the modifier scoped to the group, or null when the id is unknown
   * or belongs to another group.
   */
  private async getModifierById(props: {
    modifierId: string;
    modifierGroupId: string;
  }): Promise<UpdateModifierResponse> {
    const [modifier] = await this.db
      .select()
      .from(modifiers)
      .where(
        and(
          eq(modifiers.id, props.modifierId),
          eq(modifiers.modifierGroupId, props.modifierGroupId),
        ),
      )
      .limit(1);

    return { modifier: modifier ?? null };
  }

  /**
   * Resolves the group scoped to the workspace, for tenant scoping, the
   * audit rows' organization id, and the nesting summaries' group name.
   * Returns null when the group does not exist in this workspace.
   */
  private async getScopedGroup(props: {
    modifierGroupId: string;
    workspaceId: string;
  }) {
    const [scoped] = await this.db
      .select({
        id: modifierGroups.id,
        name: modifierGroups.name,
        organizationId: workspaces.organizationId,
      })
      .from(modifierGroups)
      .innerJoin(workspaces, eq(modifierGroups.workspaceId, workspaces.id))
      .where(
        and(
          eq(modifierGroups.id, props.modifierGroupId),
          eq(modifierGroups.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return scoped ?? null;
  }

  /**
   * Every nesting edge of the workspace, resolved through the parent group
   * (both endpoints are validated to share the workspace at write time).
   */
  private async getWorkspaceNestingEdges(
    workspaceId: string,
  ): Promise<NestingEdge[]> {
    const rows = await this.db
      .select({
        parentGroupId: modifierGroupNesting.parentGroupId,
        childGroupId: modifierGroupNesting.childGroupId,
      })
      .from(modifierGroupNesting)
      .innerJoin(
        modifierGroups,
        eq(modifierGroupNesting.parentGroupId, modifierGroups.id),
      )
      .where(eq(modifierGroups.workspaceId, workspaceId));

    return rows;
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
}

export type {
  GetModifierGroupsProps,
  GetModifierGroupsFilters,
  GetModifierGroupsResponse,
  GetModifierGroupByIdProps,
  GetModifierGroupByIdResponse,
  CreateModifierGroupInput,
  CreateModifierGroupProps,
  CreateModifierGroupResponse,
  UpdateModifierGroupInput,
  UpdateModifierGroupProps,
  UpdateModifierGroupResponse,
  GetModifiersProps,
  GetModifiersResponse,
  CreateModifierInput,
  CreateModifierProps,
  CreateModifierResponse,
  UpdateModifierInput,
  UpdateModifierProps,
  UpdateModifierResponse,
  AttachChildGroupProps,
  AttachChildGroupResponse,
  GetChildrenProps,
  GetChildrenResponse,
};
export {
  createModifierGroupSchema,
  createModifierGroupResponseSchema,
  updateModifierGroupSchema,
  updateModifierGroupResponseSchema,
  getModifierGroupsFiltersSchema,
  getModifierGroupsResponseSchema,
  getModifierGroupByIdResponseSchema,
  createModifierSchema,
  createModifierResponseSchema,
  updateModifierSchema,
  updateModifierResponseSchema,
  getModifiersResponseSchema,
  attachChildGroupSchema,
  attachChildGroupResponseSchema,
  getChildrenResponseSchema,
  ModifierGroupsService,
};
