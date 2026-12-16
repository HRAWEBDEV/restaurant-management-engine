import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  TaxClassesService,
  createTaxClassResponseSchema,
  createTaxClassSchema,
  deleteTaxClassResponseSchema,
  getTaxClassesResponseSchema,
  updateTaxClassResponseSchema,
  updateTaxClassSchema,
} from "../../../services/taxClassesService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Tax class routes, mounted after both tenant middlewares: organizationMember
 * middleware resolves the organization membership and workspaceRoleMiddleware
 * the effective workspace role before the handler runs — and the workspace is
 * addressed only through the x-workspace-id header (no path param, so the
 * header is the single source of truth and cannot disagree with the path).
 * requireLevelPermissions enforces the catalog tax grants at
 * organizationWorkspace level — organization owners (implicit workspace
 * admins) and workspace admins manage tax classes, workspace members get 403
 * until granted.
 */
const taxClassesRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getTaxClassesRoute = createRoute({
  operationId: "getTaxClasses",
  method: "get",
  path: "/workspace/catalog/tax-classes",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the active workspace's tax classes",
  description:
    "Returns every tax class of the workspace named by the x-workspace-id header, oldest created first. Requires membership of the workspace's organization and catalog:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's tax classes, oldest created first",
      content: {
        "application/json": {
          schema: getTaxClassesResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:read",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const createTaxClassRoute = createRoute({
  operationId: "createTaxClass",
  method: "post",
  path: "/workspace/catalog/tax-classes",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:tax:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Create a tax class in the active workspace",
  description:
    "Creates a named tax rate (rate in basis points, e.g. 825 = 8.25%) in the workspace named by the x-workspace-id header. The first class of a workspace is always the default; passing isDefault: true promotes the new class and demotes the previous default on the same transaction. The actor is taken from the session and a tax_class.created audit row is written on the same transaction. Requires catalog:tax:create; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createTaxClassSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Tax class created",
      content: {
        "application/json": {
          schema: createTaxClassResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:tax:create",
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
      description: "A tax class with that name already exists in the workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateTaxClassRoute = createRoute({
  operationId: "updateTaxClass",
  method: "patch",
  path: "/workspace/catalog/tax-classes/{taxClassId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:tax:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Update a tax class of the active workspace",
  description:
    "Updates a tax class's name, rate, and/or default flag. Setting isDefault: true promotes the class and demotes the previous default; setting isDefault: false on the current default is rejected as a conflict — promote another class instead, so the workspace never loses its default while classes remain. A no-change request returns the current row without writing an audit row. Requires catalog:tax:update; a tax_class.updated audit row with the field-level diff is written on the same transaction. A tax class of another workspace is indistinguishable from a missing one and reported as not found; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      taxClassId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateTaxClassSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Tax class updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateTaxClassResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:tax:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No tax class with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "Another tax class in the workspace already uses that name, or the caller tried to unset the default flag on the current default",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteTaxClassRoute = createRoute({
  operationId: "deleteTaxClass",
  method: "delete",
  path: "/workspace/catalog/tax-classes/{taxClassId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:tax:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Delete a tax class of the active workspace",
  description:
    "Hard-deletes the tax class (tax classes carry no archive flag — items reference a rate, not a historical row). When the deleted class was the workspace's default, the oldest remaining class is promoted on the same transaction with its own tax_class.updated audit row; with no remaining class, the workspace is left without a default until one is created. Requires catalog:tax:delete; a tax_class.deleted audit row is written on the same transaction. A tax class of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      taxClassId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Tax class deleted",
      content: {
        "application/json": {
          schema: deleteTaxClassResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:tax:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No tax class with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

taxClassesRoutes.openapi(getTaxClassesRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new TaxClassesService(db).getTaxClasses({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

taxClassesRoutes.openapi(createTaxClassRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TaxClassesService(db).createTaxClass({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.taxClass) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

taxClassesRoutes.openapi(updateTaxClassRoute, async (c) => {
  const { taxClassId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TaxClassesService(db).updateTaxClass({
    ...body,
    id: taxClassId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.taxClass) {
    throw new NotFoundError("tax class not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

taxClassesRoutes.openapi(deleteTaxClassRoute, async (c) => {
  const { taxClassId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TaxClassesService(db).deleteTaxClass({
    id: taxClassId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.taxClass) {
    throw new NotFoundError("tax class not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { taxClassesRoutes };
