import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  addSystemUnitConversionsResponseSchema,
  createConversionResponseSchema,
  createConversionSchema,
  deleteConversionResponseSchema,
  getConversionsResponseSchema,
  UnitConversionsService,
} from "../../../services/unitConversionsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Unit conversion routes — the workspace's explicit unit math. The ledger
 * normalizes quantities through these rows at write time; deleting one
 * never reinterprets past movements. Conversion management is guarded by
 * inventory:ingredient:update (ingredient-domain config) at
 * organizationWorkspace level, mirroring the catalog mounts.
 */
const inventoryUnitConversionsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getConversionsRoute = createRoute({
  operationId: "getConversions",
  method: "get",
  path: "/workspace/inventory/unit-conversions",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "List the active workspace's unit conversions",
  description:
    "Returns every explicit conversion of the workspace named by the x-workspace-id header (1 from_unit = factor to_unit), from-unit first. Requires membership of the workspace's organization and inventory:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's unit conversions",
      content: {
        "application/json": {
          schema: getConversionsResponseSchema,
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

const createConversionRoute = createRoute({
  operationId: "createConversion",
  method: "post",
  path: "/workspace/inventory/unit-conversions",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:ingredient:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Declare a unit conversion in the active workspace",
  description:
    "Declares that 1 from_unit equals factor to_unit in the workspace named by the x-workspace-id header (e.g. 1 kg = 1000 gram). Conversions are exact-direction only — the inverse is never assumed, so declare both directions when both are needed. A unit converting to itself is rejected (identity is implicit) as is a pair already declared. Requires inventory:ingredient:update; a unit_conversion.created audit row is written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createConversionSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Conversion declared",
      content: {
        "application/json": {
          schema: createConversionResponseSchema,
        },
      },
    },
    400: {
      description:
        "Invalid input, including a unit converting to itself (identity is implicit)",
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:ingredient:update",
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
      description: "The unit pair already has a conversion in this workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const addSystemUnitConversionRoute = createRoute({
  operationId: "addSystemUnitConversion",
  method: "post",
  path: "/workspace/inventory/unit-conversions/system",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:ingredient:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Add the system unit conversions to the active workspace",
  description:
    "Bulk-adds the curated system families — weight units into gram, volume units into ml, and grouping counts into each — matching the ingredient base units the ledger normalizes to. Idempotent: pairs already declared in the workspace are skipped and never rewritten, so re-running never disturbs a customized factor. Every newly inserted row writes its own unit_conversion.created audit row (no events — config). Requires inventory:ingredient:update.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description:
        "The system conversions are in place, with the insert/skip counts",
      content: {
        "application/json": {
          schema: addSystemUnitConversionsResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:ingredient:update",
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
  },
});

const deleteConversionRoute = createRoute({
  operationId: "deleteConversion",
  method: "delete",
  path: "/workspace/inventory/unit-conversions/{conversionId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:ingredient:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Delete a unit conversion of the active workspace",
  description:
    "Deletes the conversion row. Movements already recorded stay normalized (the ledger converts at write time), but future quantities in the deleted unit pair are rejected until a replacement conversion is declared. Requires inventory:ingredient:update; a unit_conversion.deleted audit row is written on the same transaction. A conversion of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      conversionId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Conversion deleted",
      content: {
        "application/json": {
          schema: deleteConversionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:ingredient:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No conversion with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventoryUnitConversionsRoutes.openapi(getConversionsRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new UnitConversionsService(db).getUnitConversions({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

inventoryUnitConversionsRoutes.openapi(createConversionRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new UnitConversionsService(db).createConversion({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.conversion) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

inventoryUnitConversionsRoutes.openapi(addSystemUnitConversionRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new UnitConversionsService(db).addSystemUnitConversions({
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.system) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.OK);
});

inventoryUnitConversionsRoutes.openapi(deleteConversionRoute, async (c) => {
  const { conversionId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new UnitConversionsService(db).deleteConversion({
    id: conversionId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.conversion) {
    throw new NotFoundError("conversion not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { inventoryUnitConversionsRoutes };
