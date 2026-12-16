import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import { getPosMenuResponseSchema, PosMenuService } from "../../../services/posMenuService";
import { type AuthContext } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * The composite POS menu read, mounted in the workspace-scoped zone: both
 * tenant headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. Any workspace member role set
 * that grants catalog:read may poll it.
 */
const menuRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getPosMenuRoute = createRoute({
  operationId: "getPosMenu",
  method: "get",
  path: "/workspace/catalog/menu",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "The composite POS menu of the active workspace",
  description:
    "One snapshot for POS clients to poll: the workspace's active categories in position order, each with its active, currently-orderable items (position order) carrying every variant and every modifier group reachable from the item — flat by parent (parentGroupId + depth) with the group's active modifiers, so clients rebuild the at-most-three-level nesting locally. Availability filtering is deliberate: archived categories/items never leak, an 86'd item (unexpired) is out, and an item outside all of its windows — interpreted in the workspace timezone — is out; categories left with no orderable items are dropped. Prices stay raw deltas; order validation resolves them server-side. The response also carries the workspace's currency and timezone. Requires membership of the workspace's organization and catalog:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's current menu snapshot",
      content: {
        "application/json": {
          schema: getPosMenuResponseSchema,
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
      description: "The workspace disappeared between the tenant check and the read",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

menuRoutes.openapi(getPosMenuRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new PosMenuService(db).getPosMenu({
    workspaceId,
  });

  if (!result) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.OK);
});

export { menuRoutes };
