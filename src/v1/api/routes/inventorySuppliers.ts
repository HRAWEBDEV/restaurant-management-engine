import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createSupplierResponseSchema,
  createSupplierSchema,
  getSuppliersResponseSchema,
  SuppliersService,
  updateSupplierResponseSchema,
  updateSupplierSchema,
} from "../../../services/suppliersService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Supplier routes, workspace-scoped like the catalog mounts: both tenant
 * headers are required and the workspace is addressed only through the
 * x-workspace-id header. requireLevelPermissions enforces the inventory
 * grants at organizationWorkspace level.
 */
const inventorySuppliersRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getSuppliersRoute = createRoute({
  operationId: "getSuppliers",
  method: "get",
  path: "/workspace/inventory/suppliers",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "List the active workspace's suppliers",
  description:
    "Returns every supplier of the workspace named by the x-workspace-id header in name order, archived ones included. Requires membership of the workspace's organization and inventory:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's suppliers, name ordered",
      content: {
        "application/json": {
          schema: getSuppliersResponseSchema,
        },
      },
    },
    401: {
      description: "Not signed in",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    403: {
      description:
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:read",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const createSupplierRoute = createRoute({
  operationId: "createSupplier",
  method: "post",
  path: "/workspace/inventory/suppliers",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:supplier:create",
    }),
  ],
  tags: ["inventory"],
  summary: "Create a supplier in the active workspace",
  description:
    "Creates a supplier in the workspace named by the x-workspace-id header. The actor is taken from the session; a supplier.created audit row and an inventory.supplier.created event are written on the same transaction. Requires inventory:supplier:create; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createSupplierSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Supplier created",
      content: {
        "application/json": {
          schema: createSupplierResponseSchema,
        },
      },
    },
    400: {
      description: "Invalid input",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    401: {
      description: "Not signed in",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    403: {
      description:
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:supplier:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "The workspace disappeared between the tenant check and the insert",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "A supplier with that name already exists in the workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateSupplierRoute = createRoute({
  operationId: "updateSupplier",
  method: "patch",
  path: "/workspace/inventory/suppliers/{supplierId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:supplier:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Update a supplier of the active workspace",
  description:
    "Updates a supplier's name, contact fields, notes, and/or active flag. A no-change request returns the current row without writing an audit row. Requires inventory:supplier:update; a supplier.updated audit row with the field-level diff and an inventory.supplier.updated event are written on the same transaction. A supplier of another workspace is indistinguishable from a missing one and reported as not found. Suppliers are never hard-deleted — deactivate with isActive=false.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      supplierId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateSupplierSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Supplier updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateSupplierResponseSchema,
        },
      },
    },
    400: {
      description: "Invalid input",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    401: {
      description: "Not signed in",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    403: {
      description:
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:supplier:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No supplier with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "Another supplier in the workspace already uses that name",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventorySuppliersRoutes.openapi(getSuppliersRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new SuppliersService(db).getSuppliers({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

inventorySuppliersRoutes.openapi(createSupplierRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new SuppliersService(db).createSupplier({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.supplier) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

inventorySuppliersRoutes.openapi(updateSupplierRoute, async (c) => {
  const { supplierId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new SuppliersService(db).updateSupplier({
    ...body,
    id: supplierId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.supplier) {
    throw new NotFoundError("supplier not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { inventorySuppliersRoutes };
