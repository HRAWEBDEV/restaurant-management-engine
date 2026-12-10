import { z } from "@hono/zod-openapi";
import { and, asc, desc, eq } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  selectSupplierSchema,
  suppliers,
} from "../db/schemas/suppliers";
import { workspaces } from "../db/schemas/workspaces";
import { supplierActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { dispatchDomainEvent } from "../events/bus";
import { InternalError } from "../utils/InternalError";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const createSupplierSchema = z.object({
  name: z.string().min(1).max(100),
  email: z.email().max(255).nullable().optional(),
  phone: z.string().min(1).max(50).nullable().optional(),
  notes: z.string().nullable().optional(),
});

type CreateSupplierInput = z.infer<typeof createSupplierSchema>;

type CreateSupplierProps = CreateSupplierInput & {
  workspaceId: string;
  userId: string;
};

const createSupplierResponseSchema = z.object({
  supplier: selectSupplierSchema.nullable(),
});

type CreateSupplierResponse = z.infer<typeof createSupplierResponseSchema>;

const updateSupplierSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  email: z.email().max(255).nullable().optional(),
  phone: z.string().min(1).max(50).nullable().optional(),
  notes: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
});

type UpdateSupplierInput = z.infer<typeof updateSupplierSchema>;

type UpdateSupplierProps = UpdateSupplierInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateSupplierResponseSchema = z.object({
  supplier: selectSupplierSchema.nullable(),
});

type UpdateSupplierResponse = z.infer<typeof updateSupplierResponseSchema>;

const getSuppliersFiltersSchema = z.object({
  workspaceId: z.uuid(),
});

type GetSuppliersFilters = z.infer<typeof getSuppliersFiltersSchema>;

type GetSuppliersProps = {
  filters: GetSuppliersFilters;
};

const getSuppliersResponseSchema = z.object({
  suppliers: z.array(selectSupplierSchema),
});

type GetSuppliersResponse = z.infer<typeof getSuppliersResponseSchema>;

type GetSupplierByIdProps = {
  id: string;
  workspaceId: string;
};

const getSupplierByIdResponseSchema = z.object({
  supplier: selectSupplierSchema.nullable(),
});

type GetSupplierByIdResponse = z.infer<typeof getSupplierByIdResponseSchema>;

/**
 * Data access service for suppliers — the vendors ingredients are
 * purchased from. Every query is scoped by `workspaceId`; permissions are
 * enforced by the route layer. Suppliers are never hard-deleted through the
 * api (PATCH flips `is_active`), so purchase orders keep addressing them.
 * Accepts either the shared db instance or a transaction executor, so the
 * same service can be reused inside `db.transaction(...)` blocks.
 */
class SuppliersService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns every supplier of the workspace, name first — archived ones
   * included (this is the back-office read; ingredient forms pick from the
   * full list).
   */
  async getSuppliers(
    props: GetSuppliersProps,
  ): Promise<GetSuppliersResponse> {
    const rows = await this.db
      .select()
      .from(suppliers)
      .where(eq(suppliers.workspaceId, props.filters.workspaceId))
      .orderBy(asc(suppliers.name), desc(suppliers.createdAt));

    return { suppliers: rows };
  }

  /**
   * Returns a single supplier scoped to the workspace, or null when the id
   * is unknown or belongs to another workspace.
   */
  async getSupplierById(
    props: GetSupplierByIdProps,
  ): Promise<GetSupplierByIdResponse> {
    const [supplier] = await this.db
      .select()
      .from(suppliers)
      .where(
        and(
          eq(suppliers.id, props.id),
          eq(suppliers.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return { supplier: supplier ?? null };
  }

  /**
   * Creates a supplier in the workspace. A name already used in the
   * workspace raises `ConflictError`. A `supplier.created` activity row and
   * an `inventory.supplier.created` event are written on the same
   * transaction.
   *
   * Returns null when the workspace does not exist.
   */
  async createSupplier(
    props: CreateSupplierProps,
  ): Promise<CreateSupplierResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { supplier: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { supplier, event } = await this.db.transaction(async (tx) => {
        const [supplier] = await tx
          .insert(suppliers)
          .values({
            workspaceId: props.workspaceId,
            name: props.name,
            email: props.email ?? null,
            phone: props.phone ?? null,
            notes: props.notes ?? null,
          })
          .returning();

        if (!supplier) {
          throw new InternalError("supplier insert returned no row");
        }

        await new ActivityLogger(tx).recordChange(supplierActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "created",
          entityId: supplier.id,
          after: supplier,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "inventory.supplier.created",
          payload: { supplierId: supplier.id },
          actorUserId: props.userId,
        });

        return { supplier, event };
      });

      dispatchDomainEvent(event);

      return { supplier };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("supplier name already exists in this workspace");
      }

      throw error;
    }
  }

  /**
   * Updates a supplier's name, contact fields, notes, and/or active flag
   * scoped to the workspace. A no-change request returns the current row
   * without writing an audit row. A name already used by another supplier
   * raises `ConflictError`. A `supplier.updated` activity row with the
   * field-level diff and an `inventory.supplier.updated` event are written
   * on the same transaction.
   *
   * Returns null when the supplier does not exist in this workspace.
   */
  async updateSupplier(
    props: UpdateSupplierProps,
  ): Promise<UpdateSupplierResponse> {
    const { supplier: existing } = await this.getSupplierById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { supplier: null };
    }

    const values: Partial<typeof suppliers.$inferInsert> = {};

    if (props.name !== undefined && props.name !== existing.name) {
      values.name = props.name;
    }

    if (props.email !== undefined && props.email !== existing.email) {
      values.email = props.email ?? null;
    }

    if (props.phone !== undefined && props.phone !== existing.phone) {
      values.phone = props.phone ?? null;
    }

    if (props.notes !== undefined && props.notes !== existing.notes) {
      values.notes = props.notes ?? null;
    }

    if (props.isActive !== undefined && props.isActive !== existing.isActive) {
      values.isActive = props.isActive;
    }

    if (Object.keys(values).length === 0) {
      return { supplier: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { supplier: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    try {
      const { supplier, event } = await this.db.transaction(async (tx) => {
        const [supplier] = await tx
          .update(suppliers)
          .set(values)
          .where(
            and(
              eq(suppliers.id, props.id),
              eq(suppliers.workspaceId, props.workspaceId),
            ),
          )
          .returning();

        if (!supplier) {
          throw new InternalError("supplier update returned no row");
        }

        await new ActivityLogger(tx).recordChange(supplierActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: supplier.id,
          before: existing,
          after: supplier,
        });

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "inventory.supplier.updated",
          payload: { supplierId: supplier.id },
          actorUserId: props.userId,
        });

        return { supplier, event };
      });

      dispatchDomainEvent(event);

      return { supplier };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError("supplier name already exists in this workspace");
      }

      throw error;
    }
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
  CreateSupplierInput,
  CreateSupplierProps,
  CreateSupplierResponse,
  UpdateSupplierInput,
  UpdateSupplierProps,
  UpdateSupplierResponse,
  GetSuppliersFilters,
  GetSuppliersProps,
  GetSuppliersResponse,
  GetSupplierByIdProps,
  GetSupplierByIdResponse,
};
export {
  createSupplierSchema,
  createSupplierResponseSchema,
  updateSupplierSchema,
  updateSupplierResponseSchema,
  getSuppliersFiltersSchema,
  getSuppliersResponseSchema,
  getSupplierByIdResponseSchema,
  SuppliersService,
};
