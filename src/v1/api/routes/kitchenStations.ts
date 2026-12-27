import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createStationResponseSchema,
  createStationSchema,
  getKitchenStationsResponseSchema,
  KitchenStationsService,
  reorderStationsResponseSchema,
  reorderStationsSchema,
  updateStationResponseSchema,
  updateStationSchema,
} from "../../../services/kitchenStationsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Kitchen station routes, mounted in the workspace-scoped zone: both tenant
 * headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. requireLevelPermissions enforces
 * the catalog station grants at organizationWorkspace level — organization
 * owners (implicit workspace admins) and workspace admins manage stations,
 * workspace members get 403 until granted.
 */
const kitchenStationsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getStationsRoute = createRoute({
  operationId: "getStations",
  method: "get",
  path: "/workspace/catalog/stations",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the active workspace's kitchen stations",
  description:
    "Returns every station of the workspace named by the x-workspace-id header in position order (oldest created breaks ties). Requires membership of the workspace's organization and catalog:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's stations, position ordered",
      content: {
        "application/json": {
          schema: getKitchenStationsResponseSchema,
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

const createStationRoute = createRoute({
  operationId: "createStation",
  method: "post",
  path: "/workspace/catalog/stations",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:station:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Create a kitchen station in the active workspace",
  description:
    "Creates a station in the workspace named by the x-workspace-id header, appended to the end of the current order (max position + 1). The actor is taken from the session; a kitchen_station.created audit row and a catalog.station.created event are written on the same transaction. Requires catalog:station:create; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createStationSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Station created",
      content: {
        "application/json": {
          schema: createStationResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:station:create",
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
      description: "A station with that name already exists in the workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const reorderStationsRoute = createRoute({
  operationId: "reorderStations",
  method: "patch",
  path: "/workspace/catalog/stations/reorder",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:station:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Reorder the active workspace's kitchen stations",
  description:
    "Rewrites station positions from a full ordered id list — the client sends every station id of the workspace exactly once, in display order, and positions become 0..n-1. A list that does not match the workspace's current stations (stale view, foreign id, duplicate) is rejected as a conflict, so a reorder never silently drops or resurrects rows. Position is also routing config — the first station by position is the default station items without a station_id route to. Requires catalog:station:update; one kitchen_station.updated audit row and one catalog.station.updated event are written per moved station on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: reorderStationsSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "The workspace's stations in the new order",
      content: {
        "application/json": {
          schema: reorderStationsResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:station:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "The id list does not match the workspace's stations",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateStationRoute = createRoute({
  operationId: "updateStation",
  method: "patch",
  path: "/workspace/catalog/stations/{stationId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:station:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Update a kitchen station of the active workspace",
  description:
    "Updates a station's name. A no-change request returns the current row without writing an audit row. Requires catalog:station:update; a kitchen_station.updated audit row with the field-level diff and a catalog.station.updated event are written on the same transaction. A station of another workspace is indistinguishable from a missing one and reported as not found; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      stationId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateStationSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Station updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateStationResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:station:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No station with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "Another station in the workspace already uses that name",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteStationRoute = createRoute({
  operationId: "deleteStation",
  method: "delete",
  path: "/workspace/catalog/stations/{stationId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:station:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Delete a kitchen station of the active workspace",
  description:
    "Hard-deletes the station; menu items routed to it lose their routing through the set-null foreign key. Requires catalog:station:delete; a kitchen_station.deleted audit row and a catalog.station.deleted event are written on the same transaction. A station of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      stationId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Station deleted; returns the removed row",
      content: {
        "application/json": {
          schema: updateStationResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:station:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No station with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

kitchenStationsRoutes.openapi(getStationsRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new KitchenStationsService(db).getKitchenStations({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

kitchenStationsRoutes.openapi(createStationRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new KitchenStationsService(db).createStation({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.station) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

// The reorder route must be registered before the {stationId} param routes so
// PATCH /stations/reorder is not captured by the param pattern.
kitchenStationsRoutes.openapi(reorderStationsRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new KitchenStationsService(db).reorderStations({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  return c.json(result, StatusCodes.OK);
});

kitchenStationsRoutes.openapi(updateStationRoute, async (c) => {
  const { stationId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new KitchenStationsService(db).updateStation({
    ...body,
    id: stationId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.station) {
    throw new NotFoundError("station not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

kitchenStationsRoutes.openapi(deleteStationRoute, async (c) => {
  const { stationId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new KitchenStationsService(db).deleteStation({
    id: stationId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.station) {
    throw new NotFoundError("station not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { kitchenStationsRoutes };
