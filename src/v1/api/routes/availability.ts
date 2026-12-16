import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createAvailabilityWindowResponseSchema,
  createAvailabilityWindowSchema,
  getAvailabilityWindowsResponseSchema,
  AvailabilityWindowsService,
} from "../../../services/availabilityWindowsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Availability window routes, mounted in the workspace-scoped zone: both
 * tenant headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. requireLevelPermissions enforces
 * the catalog availability grants at organizationWorkspace level.
 */
const availabilityRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getAvailabilityWindowsRoute = createRoute({
  operationId: "getAvailabilityWindows",
  method: "get",
  path: "/workspace/catalog/items/{itemId}/availability",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the availability windows of a menu item",
  description:
    "Returns every recurring orderable window of the item, oldest created first. Windows are interpreted in the workspace timezone at read time; an item with no windows is always available time-wise. Requires membership of the workspace's organization and catalog:read; an item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "The item's availability windows",
      content: {
        "application/json": {
          schema: getAvailabilityWindowsResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:read",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No item with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const createAvailabilityWindowRoute = createRoute({
  operationId: "createAvailabilityWindow",
  method: "post",
  path: "/workspace/catalog/items/{itemId}/availability",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:availability:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Create an availability window on a menu item",
  description:
    "Creates a recurring orderable window ({ daysOfWeek: 0-6 with 0 = Sunday, startTime / endTime as HH:MM, effectiveFrom? / effectiveUntil? as YYYY-MM-DD, inclusive }). An endTime before startTime wraps midnight with daysOfWeek naming the start day; an equal pair is a zero-length window and rejected with 400. Windows are immutable — changing one is delete and recreate. The actor is taken from the session; an availability_window.created audit row and a catalog.availability_window.created event are written on the same transaction. Requires catalog:availability:create; 404 when the item is not in this workspace.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createAvailabilityWindowSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Availability window created",
      content: {
        "application/json": {
          schema: createAvailabilityWindowResponseSchema,
        },
      },
    },
    400: {
      description:
        "Invalid input, a zero-length window, or a malformed time/date",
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:availability:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No item with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteAvailabilityWindowRoute = createRoute({
  operationId: "deleteAvailabilityWindow",
  method: "delete",
  path: "/workspace/catalog/items/{itemId}/availability/{windowId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:availability:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Delete an availability window of a menu item",
  description:
    "Hard-deletes the window (scheduling config, not order-referenced state); the item becomes available per its remaining windows, or always when none remain. Requires catalog:availability:delete; an availability_window.deleted audit row and a catalog.availability_window.deleted event are written on the same transaction. A window of another item is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
      windowId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Availability window deleted; returns the removed row",
      content: {
        "application/json": {
          schema: createAvailabilityWindowResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:availability:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No item with that id in the x-workspace-id workspace, or no such window on it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

availabilityRoutes.openapi(getAvailabilityWindowsRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new AvailabilityWindowsService(
    db,
  ).getAvailabilityWindows({
    itemId,
    workspaceId,
  });

  if (!result) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

availabilityRoutes.openapi(createAvailabilityWindowRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new AvailabilityWindowsService(
    db,
  ).createAvailabilityWindow({
    ...body,
    itemId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.window) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.CREATED);
});

availabilityRoutes.openapi(deleteAvailabilityWindowRoute, async (c) => {
  const { itemId, windowId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new AvailabilityWindowsService(
    db,
  ).deleteAvailabilityWindow({
    itemId,
    windowId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.window) {
    throw new NotFoundError(
      "menu item not found in this workspace, or no such availability window on it",
    );
  }

  return c.json(result, StatusCodes.OK);
});

export { availabilityRoutes };
