import { z } from "@hono/zod-openapi";
import { and, asc, eq } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  selectUnitConversionSchema,
  unitConversions,
} from "../db/schemas/unitConversions";
import { workspaces } from "../db/schemas/workspaces";
import { unitConversionSeedRows } from "../db/seed/unitConversions.data";
import { unitConversionActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const unitSchema = z.string().min(1).max(50);

const createConversionSchema = z
  .object({
    fromUnit: unitSchema,
    toUnit: unitSchema,
    factor: z.number().positive(),
  })
  .refine((input) => input.fromUnit !== input.toUnit, {
    message: "a unit converts to itself implicitly; declare only real pairs",
  });

type CreateConversionInput = z.infer<typeof createConversionSchema>;

type CreateConversionProps = CreateConversionInput & {
  workspaceId: string;
  userId: string;
};

const createConversionResponseSchema = z.object({
  conversion: selectUnitConversionSchema.nullable(),
});

type CreateConversionResponse = z.infer<typeof createConversionResponseSchema>;

const getConversionsFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetConversionsFilters = z.infer<typeof getConversionsFiltersSchema>;

type GetConversionsProps = {
  filters: GetConversionsFilters;
};

const getConversionsResponseSchema = z.object({
  conversions: z.array(selectUnitConversionSchema),
});

type GetConversionsResponse = z.infer<typeof getConversionsResponseSchema>;

type DeleteConversionProps = {
  id: string;
  workspaceId: string;
  userId: string;
};

const deleteConversionResponseSchema = z.object({
  conversion: selectUnitConversionSchema.nullable(),
});

type DeleteConversionResponse = z.infer<typeof deleteConversionResponseSchema>;

const addSystemUnitConversionsPropsSchema = z.object({
  workspaceId: z.uuid(),
  userId: z.string().min(1),
});

type AddSystemUnitConversionsProps = z.infer<
  typeof addSystemUnitConversionsPropsSchema
>;

const addSystemUnitConversionsSummarySchema = z.object({
  added: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

const addSystemUnitConversionsResponseSchema = z.object({
  system: addSystemUnitConversionsSummarySchema.nullable(),
});

type AddSystemUnitConversionsResponse = z.infer<
  typeof addSystemUnitConversionsResponseSchema
>;

/**
 * Data access service for unit conversions — the workspace's explicit unit
 * math. Every query is scoped by `workspaceId`; permissions are enforced by
 * the route layer. Rows are delete-and-recreate config (no update route):
 * the ledger normalizes at write time, so deleting a conversion never
 * reinterprets past movements. Accepts either the shared db instance or a
 * transaction executor, so the same service can be reused inside
 * `db.transaction(...)` blocks.
 */
class UnitConversionsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every conversion of the workspace, from-unit first.
   */
  async getUnitConversions(
    props: GetConversionsProps,
  ): Promise<GetConversionsResponse> {
    const conversions = await this.db
      .select()
      .from(unitConversions)
      .where(eq(unitConversions.workspaceId, props.filters.workspaceId))
      .orderBy(
        asc(unitConversions.fromUnit),
        asc(unitConversions.toUnit),
      );

    return { conversions };
  }

  /**
   * Declares that 1 `fromUnit` equals `factor` `toUnit` in the workspace.
   * An already-declared pair raises `ConflictError`. A
   * `unit_conversion.created` activity row is written on the same
   * transaction.
   *
   * Returns null when the workspace does not exist.
   */
  async createConversion(
    props: CreateConversionProps,
  ): Promise<CreateConversionResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { conversion: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { conversion } = await this.db.transaction(async (tx) => {
        const [conversion] = await tx
          .insert(unitConversions)
          .values({
            workspaceId: props.workspaceId,
            fromUnit: props.fromUnit,
            toUnit: props.toUnit,
            factor: props.factor,
          })
          .returning();

        if (!conversion) {
          throw new InternalError("unit conversion insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(unitConversionActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: conversion.id,
          after: conversion,
        });

        return { conversion };
      });

      return { conversion };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "this unit pair already has a conversion in this workspace",
        );
      }

      throw error;
    }
  }

  /**
   * Bulk-adds the workspace's system unit conversions — the curated seed
   * families (weight -> gram, volume -> ml, grouping counts -> each) from
   * `src/db/seed/unitConversions.data.ts`. Idempotent: pairs already declared
   * in the workspace are skipped and never rewritten, so a conversion
   * someone has since customized keeps its factor. Each newly inserted row
   * writes its own `unit_conversion.created` audit row on the same
   * transaction; no domain events (config, not operational state).
   *
   * Returns null when the workspace does not exist.
   */
  async addSystemUnitConversions(
    props: AddSystemUnitConversionsProps,
  ): Promise<AddSystemUnitConversionsResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { system: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const rows = unitConversionSeedRows.map((row) => ({
      ...row,
      workspaceId: props.workspaceId,
    }));

    const { added, skipped } = await this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(unitConversions)
        .values(rows)
        .onConflictDoNothing({
          target: [
            unitConversions.workspaceId,
            unitConversions.fromUnit,
            unitConversions.toUnit,
          ],
        })
        .returning();

      const logger = new ActivityLogger(tx);
      for (const conversion of inserted) {
        await logger.recordChange(unitConversionActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: conversion.id,
          after: conversion,
        });
      }

      return {
        added: inserted.length,
        skipped: rows.length - inserted.length,
      };
    });

    return { system: { added, skipped, total: rows.length } };
  }

  /**
   * Deletes a conversion scoped to the workspace. A
   * `unit_conversion.deleted` activity row is written on the same
   * transaction.
   *
   * Returns null when the conversion does not exist in this workspace.
   */
  async deleteConversion(
    props: DeleteConversionProps,
  ): Promise<DeleteConversionResponse> {
    const [existing] = await this.db
      .select()
      .from(unitConversions)
      .where(
        and(
          eq(unitConversions.id, props.id),
          eq(unitConversions.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    if (!existing) {
      return { conversion: null };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { conversion: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { conversion } = await this.db.transaction(async (tx) => {
      const [conversion] = await tx
        .delete(unitConversions)
        .where(
          and(
            eq(unitConversions.id, props.id),
            eq(unitConversions.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!conversion) {
        throw new InternalError("unit conversion delete returned no row");
      }

      await new ActivityLogger(tx).recordChange(unitConversionActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "deleted",
        entityId: conversion.id,
        before: existing,
      });

      return { conversion };
    });

    return { conversion };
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
  CreateConversionInput,
  CreateConversionProps,
  CreateConversionResponse,
  GetConversionsFilters,
  GetConversionsProps,
  GetConversionsResponse,
  DeleteConversionProps,
  DeleteConversionResponse,
  AddSystemUnitConversionsProps,
  AddSystemUnitConversionsResponse,
};
export {
  createConversionSchema,
  createConversionResponseSchema,
  getConversionsFiltersSchema,
  getConversionsResponseSchema,
  deleteConversionResponseSchema,
  addSystemUnitConversionsPropsSchema,
  addSystemUnitConversionsSummarySchema,
  addSystemUnitConversionsResponseSchema,
  UnitConversionsService,
};
