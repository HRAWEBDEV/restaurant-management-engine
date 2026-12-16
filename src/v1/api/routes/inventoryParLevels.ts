import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  getParLevelsResponseSchema,
  IngredientsService,
  replaceParLevelsResponseSchema,
  replaceParLevelsSchema,
} from "../../../services/ingredientsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Par level routes — the reorder config behind the below-par report. The
 * PUT carries the whole state: rows in the list are upserted, par rows for
 * ingredients absent from it are deleted. Par management is guarded by
 * inventory:ingredient:update (ingredient-domain config) at
 * organizationWorkspace level, mirroring the catalog mounts.
 */
const inventoryParLevelsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getParLevelsRoute = createRoute({
  operationId: "getParLevels",
  method: "get",
  path: "/workspace/inventory/par-levels",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "List the active workspace's par levels",
  description:
    "Returns the workspace's par levels with their ingredient names, ingredient first. Requires membership of the workspace's organization and inventory:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's par levels",
      content: {
        "application/json": {
          schema: getParLevelsResponseSchema,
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

const replaceParLevelsRoute = createRoute({
  operationId: "replaceParLevels",
  method: "put",
  path: "/workspace/inventory/par-levels",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:ingredient:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Replace the active workspace's par levels",
  description:
    "Replaces the workspace's par configuration from a full list: rows in the list are upserted (inserted or updated), par rows for ingredients absent from it are deleted — a PUT carries the whole state. par_quantity is what the shelf should hold after a full restock; reorder_threshold is the on-hand level at or below which the ingredient appears in the below-par stock report. Requires inventory:ingredient:update; one par_level audit row per created/updated/deleted level is written on the same transaction, anchored on the ingredient id.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: replaceParLevelsSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "The workspace's par levels after the replace",
      content: {
        "application/json": {
          schema: replaceParLevelsResponseSchema,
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
      description: "An ingredient in the list is unknown in this workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventoryParLevelsRoutes.openapi(getParLevelsRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new IngredientsService(db).getParLevels({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

inventoryParLevelsRoutes.openapi(replaceParLevelsRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new IngredientsService(db).replaceParLevels({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  return c.json(result, StatusCodes.OK);
});

export { inventoryParLevelsRoutes };
