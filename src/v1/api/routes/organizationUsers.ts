import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createOrganizationUserResponseSchema,
  createOrganizationUserSchema,
  OrganizationUsersService,
} from "../../../services/organizationUsersService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import {
  getContextOrganizationMember,
  organizationIdHeaderSchema,
} from "../../../utils/organizationContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Organization-scoped direct user creation. The route mounts after
 * organizationMemberMiddleware and addresses the organization only through the
 * x-organization-id header — no path param, so the header is the single source
 * of truth and cannot disagree with the path. The permission check is
 * declarative via requireLevelPermissions.
 */
const organizationUsersRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const createOrganizationUserRoute = createRoute({
  operationId: "createOrganizationUser",
  method: "post",
  path: "/organization/users",
  middleware: [
    requireLevelPermissions({
      level: "organization",
      permission: "organization:user:create",
    }),
  ],
  tags: ["users"],
  summary: "Create a user account and join it to the active organization",
  description:
    "Creates a user account on behalf of the organization named by the x-organization-id header: inserts the user and their email/password credential, then the organization membership (plain member) — and, when a workspaceId belonging to that organization is supplied, a workspace membership (plain member) — all in one transaction. An initial password must be provided; the created user signs in with it and can change it later. When a workspaceId is given, the workspace must belong to the organization, else it is reported as not found. An email or username that already belongs to a user is rejected as a conflict. Requires membership of the organization and organization:user:create; anything else is rejected as forbidden.",
  request: {
    headers: organizationIdHeaderSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createOrganizationUserSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "User created and joined to the organization (and workspace)",
      content: {
        "application/json": {
          schema: createOrganizationUserResponseSchema,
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
        "Not a member of the x-organization-id organization, or the caller's role does not grant organization:user:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "The given workspaceId does not name a workspace of the x-organization-id organization",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "The email or username already belongs to a user, or the user is already a member of the organization",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

organizationUsersRoutes.openapi(createOrganizationUserRoute, async (c) => {
  const body = c.req.valid("json");
  const member = getContextOrganizationMember(c);
  const actor = getContextUser(c);

  const result = await new OrganizationUsersService(db).createOrganizationUser({
    organizationId: member.organizationId,
    // Always from the session; never from the request body.
    createdBy: actor.id,
    name: body.name,
    firstName: body.firstName,
    lastName: body.lastName,
    username: body.username,
    email: body.email,
    password: body.password,
    workspaceId: body.workspaceId,
  });

  return c.json(result, StatusCodes.CREATED);
});

export { organizationUsersRoutes };
