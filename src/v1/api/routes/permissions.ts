import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { type AuthContext } from "../../../utils/AuthContext";
import {
  organizationPermissions,
  organizationRoles,
} from "../../../utils/roles-permissions/organizationPermissions";
import {
  workspacePermissions,
  workspaceRoles,
} from "../../../utils/roles-permissions/workspacePermissions";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Session-scoped permission catalog. Serves the role-permission maps verbatim
 * so UIs can resolve permissions from a role without hardcoding them; the
 * response is derived from the same constants `checkLevelPermissions` checks
 * against, so it can never drift from what the API enforces. No tenant headers
 * are needed — it mounts after `use(authMiddleware)` and before the tenant
 * middlewares.
 */
const permissionsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const roleGrantsSchema = z.record(
  z.enum(organizationRoles),
  z
    .array(z.string())
    .readonly()
    .openapi({ description: "Permission strings granted to the role" }),
);

const workspaceRoleGrantsSchema = z.record(
  z.enum(workspaceRoles),
  z
    .array(z.string())
    .readonly()
    .openapi({ description: "Permission strings granted to the role" }),
);

const getPermissionsResponseSchema = z.object({
  levels: z.object({
    organization: z.object({
      roles: roleGrantsSchema,
    }),
    workspace: z.object({
      roles: workspaceRoleGrantsSchema,
    }),
  }),
});

type GetPermissionsResponse = z.infer<typeof getPermissionsResponseSchema>;

const getPermissionsRoute = createRoute({
  operationId: "getPermissions",
  method: "get",
  path: "/permissions",
  tags: ["permissions"],
  summary: "List every role's granted permissions",
  description:
    "Returns the full permission catalog grouped by level (organization, workspace) and role, derived live from the role-permission maps the API enforces against. Requires a signed-in session; no organization or workspace context.",
  responses: {
    200: {
      description: "Permission catalog by level and role",
      content: {
        "application/json": {
          schema: getPermissionsResponseSchema,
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
  },
});

permissionsRoutes.openapi(getPermissionsRoute, (c) => {
  const response: GetPermissionsResponse = {
    levels: {
      organization: { roles: organizationPermissions },
      workspace: { roles: workspacePermissions },
    },
  };

  return c.json(response, StatusCodes.OK);
});

export { getPermissionsResponseSchema };
export type { GetPermissionsResponse };
export { permissionsRoutes };
