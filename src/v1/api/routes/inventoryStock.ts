import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  getStockFiltersSchema,
  getStockResponseSchema,
  InventoryMovementsService,
  recordAdjustmentResponseSchema,
  recordAdjustmentSchema,
  recordWasteResponseSchema,
  recordWasteSchema,
} from "../../../services/inventoryMovementsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

const getStockQuerySchema = getStockFiltersSchema.omit({ workspaceId: true });

/**
 * Stock ledger routes: the on-hand projection plus the two direct movement
 * entry points (waste and manual adjustments — the sensitive ones, admin
 * only until Phase 7 tunes roles). Workspace-scoped like the catalog
 * mounts; requireLevelPermissions enforces the inventory grants at
 * organizationWorkspace level.
 */
const inventoryStockRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getStockRoute = createRoute({
  operationId: "getStock",
  method: "get",
  path: "/workspace/inventory/stock",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "Project on-hand stock per ingredient",
  description:
    "The on-hand projection: every ingredient of the workspace named by the x-workspace-id header with its ledger balance (sum of signed stock movements, in the ingredient's base unit — on-hand is never stored) and its par row when one exists. Archived ingredients are included; their stock is still real. With belowPar=true only ingredients whose balance is at or below their reorder threshold are returned (ingredients without a par row never match). Requires membership of the workspace's organization and inventory:read.",
  request: {
    headers: tenantHeadersSchema,
    query: getStockQuerySchema,
  },
  responses: {
    200: {
      description:
        "The workspace's stock levels, name ordered (below-par filtered when requested)",
      content: {
        "application/json": {
          schema: getStockResponseSchema,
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

const recordWasteRoute = createRoute({
  operationId: "recordWaste",
  method: "post",
  path: "/workspace/inventory/waste",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:waste:record",
    }),
  ],
  tags: ["inventory"],
  summary: "Record ingredient waste",
  description:
    "Appends a waste movement to the ledger: the positive quantity depletes the ingredient's stock, converted into its base unit through the workspace's explicit conversions (an unknown unit pair is rejected as a conflict, never silently assumed). The reason is mandatory. Requires inventory:waste:record — waste is one of the sensitive ledger paths, granted to admins only until Phase 7 tunes roles. An inventory.movement.recorded event is written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: recordWasteSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Waste movement recorded",
      content: {
        "application/json": {
          schema: recordWasteResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:waste:record",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No ingredient with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "No unit conversion covers the requested unit pair in this workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const recordAdjustmentRoute = createRoute({
  operationId: "recordAdjustment",
  method: "post",
  path: "/workspace/inventory/adjustments",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:adjust:create",
    }),
  ],
  tags: ["inventory"],
  summary: "Record a manual stock adjustment",
  description:
    "Appends a signed manual_adjustment movement to the ledger — the correction path for a mistaken entry (the ledger is append-only; corrections are counter-movements with a reason, never updates). The quantity is signed (positive adds stock, negative removes it) and is converted into the ingredient's base unit through the workspace's explicit conversions. The reason is mandatory. Requires inventory:adjust:create — granted to admins only until Phase 7 tunes roles. An inventory.movement.recorded event is written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: recordAdjustmentSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Adjustment movement recorded",
      content: {
        "application/json": {
          schema: recordAdjustmentResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:adjust:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No ingredient with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "No unit conversion covers the requested unit pair in this workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventoryStockRoutes.openapi(getStockRoute, async (c) => {
  const query = c.req.valid("query");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new InventoryMovementsService(db).getStockLevels({
    filters: { workspaceId, belowPar: query.belowPar },
  });

  return c.json(result, StatusCodes.OK);
});

inventoryStockRoutes.openapi(recordWasteRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new InventoryMovementsService(db).recordWaste({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  return c.json(result, StatusCodes.CREATED);
});

inventoryStockRoutes.openapi(recordAdjustmentRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new InventoryMovementsService(db).recordAdjustment({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  return c.json(result, StatusCodes.CREATED);
});

export { inventoryStockRoutes };
