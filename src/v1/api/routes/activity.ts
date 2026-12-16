import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  ActivityLogsService,
  getWorkspaceActivityResponseSchema,
} from "../../../services/activityLogsService";
import { type AuthContext } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Activity feed routes, workspace-scoped: both tenant headers are required —
 * organizationMemberMiddleware resolves the organization membership and
 * workspaceRoleMiddleware the effective workspace role before the handler
 * runs — and the workspace is addressed only through the x-workspace-id
 * header (no path param, so the header is the single source of truth).
 * requireLevelPermissions enforces activity:read, which every workspace role
 * holds — the feed is the audit context for workspace-scoped events, so any
 * member of the workspace can read it.
 */
const activityRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getActivityQuerySchema = z.object({
  entityType: z.string().min(1).max(64).optional(),
  entityId: z.string().min(1).max(255).optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const getActivityRoute = createRoute({
  operationId: "getActivity",
  method: "get",
  path: "/workspace/activity",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "activity:read",
    }),
  ],
  tags: ["activity"],
  summary: "List the active workspace's activity feed",
  description:
    "Returns the workspace's audit rows, newest first — the human-readable context for workspace-scoped domain events (an event says what changed, the feed answers who changed it and what moved). Filterable to a single entity via entityType + entityId and paginated with the before cursor (the last-seen id from the previous page; never a count, so a concurrent insert cannot shift a page). Organization-level audit rows (workspace_id null) are never part of a workspace feed. Requires membership of the workspace's organization and activity:read.",
  request: {
    headers: tenantHeadersSchema,
    query: getActivityQuerySchema,
  },
  responses: {
    200: {
      description:
        "The workspace's activity rows, id-descending, empty when none match",
      content: {
        "application/json": {
          schema: getWorkspaceActivityResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant activity:read",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

activityRoutes.openapi(getActivityRoute, async (c) => {
  const { entityType, entityId, before, limit } = c.req.valid("query");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new ActivityLogsService(db).getWorkspaceActivity({
    workspaceId,
    entityType,
    entityId,
    before,
    limit,
  });

  return c.json(result, StatusCodes.OK);
});

export { activityRoutes };
