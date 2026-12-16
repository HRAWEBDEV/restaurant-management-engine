import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  completeStockCountResponseSchema,
  completeStockCountSchema,
  createStockCountResponseSchema,
  getStockCountsResponseSchema,
  StockCountsService,
} from "../../../services/stockCountsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Stock count routes — the physical stock takes that reconcile the ledger
 * with reality. Opening a count takes inventory:count:create, completing
 * one inventory:count:update, reads inventory:read — all at
 * organizationWorkspace level, mirroring the catalog mounts. The count
 * sheet lives on the client until completion.
 */
const inventoryCountsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getStockCountsRoute = createRoute({
  operationId: "getStockCounts",
  method: "get",
  path: "/workspace/inventory/counts",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "List the active workspace's stock counts",
  description:
    "Returns the workspace's stock counts, newest first. Requires membership of the workspace's organization and inventory:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's stock counts, newest first",
      content: {
        "application/json": {
          schema: getStockCountsResponseSchema,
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

const createStockCountRoute = createRoute({
  operationId: "createStockCount",
  method: "post",
  path: "/workspace/inventory/counts",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:count:create",
    }),
  ],
  tags: ["inventory"],
  summary: "Open a stock count in the active workspace",
  description:
    "Opens a physical stock count — one open count per workspace at a time (a second one is rejected as a conflict). The count sheet is held by the client until completion; the api stores no lines while the count is open. Requires inventory:count:create; a stock_count.created audit row and an inventory.stock_count.created event are written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    201: {
      description: "Stock count opened",
      content: {
        "application/json": {
          schema: createStockCountResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:count:create",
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
      description: "The workspace already has an open stock count",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const completeStockCountRoute = createRoute({
  operationId: "completeStockCount",
  method: "post",
  path: "/workspace/inventory/counts/{countId}/complete",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:count:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Complete a stock count from its counted lines",
  description:
    "Completes the open stock count: each counted line's theoretical balance is read from the ledger, the counted quantity is converted into the ingredient's base unit, and the variance (counted - theoretical) is appended as one count_adjustment movement (source: this count) — zero-variance lines included, the count is the reconciliation record. The count flips to completed with completed_at, and the response carries every line with its theoretical balance and variance. Requires inventory:count:update; a stock_count.completed audit row, one inventory.stock_count.completed event, and one inventory.movement.recorded event per line are written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      countId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: completeStockCountSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "The completed count with per-line theoreticals and variances",
      content: {
        "application/json": {
          schema: completeStockCountResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:count:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No stock count with that id in the x-workspace-id workspace, or an ingredient is unknown in it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "The count is not open, a duplicate line ingredient, or a line unit without a declared conversion to the ingredient's base unit",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventoryCountsRoutes.openapi(getStockCountsRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new StockCountsService(db).getStockCounts({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

inventoryCountsRoutes.openapi(createStockCountRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new StockCountsService(db).createStockCount({
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.count) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

inventoryCountsRoutes.openapi(completeStockCountRoute, async (c) => {
  const { countId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new StockCountsService(db).completeStockCount({
    ...body,
    id: countId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.count) {
    throw new NotFoundError("stock count not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { inventoryCountsRoutes };
