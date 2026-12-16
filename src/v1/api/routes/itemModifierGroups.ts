import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  attachModifierGroupResponseSchema,
  attachModifierGroupSchema,
  getItemModifierGroupsResponseSchema,
  ItemModifierGroupsService,
} from "../../../services/itemModifierGroupsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Item modifier group attachment routes, mounted in the workspace-scoped
 * zone: both tenant headers are required — organizationMemberMiddleware
 * resolves the organization membership and workspaceRoleMiddleware the
 * effective workspace role before the handler runs — and the workspace is
 * addressed only through the x-workspace-id header. Attachments compose the
 * menu item's choice sets, so mutations check the catalog modifier grants at
 * organizationWorkspace level and reads check catalog:read.
 */
const itemModifierGroupsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getItemModifierGroupsRoute = createRoute({
  operationId: "getItemModifierGroups",
  method: "get",
  path: "/workspace/catalog/items/{itemId}/modifier-groups",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the modifier groups attached to a menu item",
  description:
    "Returns the item's attached modifier groups with their full rows, position first (oldest created breaks ties) — archived groups included; the composite menu read filters by is_active. Requires membership of the workspace's organization and catalog:read; an item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description:
        "The item's attachments with their group rows, position ordered",
      content: {
        "application/json": {
          schema: getItemModifierGroupsResponseSchema,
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

const attachModifierGroupRoute = createRoute({
  operationId: "attachModifierGroup",
  method: "post",
  path: "/workspace/catalog/items/{itemId}/modifier-groups",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Attach a modifier group to a menu item",
  description:
    "Attaches { modifierGroupId } to the item, appended at max position + 1. Item and group must share the workspace; a pair already attached is rejected as a conflict. Requires catalog:modifier:create; a modifier_group.attached audit row (entity: the group, summary naming the item) and a catalog.modifier_group.attached event are written on the same transaction. An item or group outside this workspace is reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: attachModifierGroupSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Modifier group attached",
      content: {
        "application/json": {
          schema: attachModifierGroupResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:modifier:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No item or modifier group with those ids in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "The group is already attached to the item",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const detachModifierGroupRoute = createRoute({
  operationId: "detachModifierGroup",
  method: "delete",
  path: "/workspace/catalog/items/{itemId}/modifier-groups/{groupId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Detach a modifier group from a menu item",
  description:
    "Removes the attachment edge between the item and the group. Requires catalog:modifier:delete; a modifier_group.detached audit row (entity: the group, summary naming the item) and a catalog.modifier_group.detached event are written on the same transaction. A missing item or attachment is reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
      groupId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Modifier group detached; returns the removed edge",
      content: {
        "application/json": {
          schema: attachModifierGroupResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:modifier:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No item with that id in the x-workspace-id workspace, or the group is not attached to it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

itemModifierGroupsRoutes.openapi(getItemModifierGroupsRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new ItemModifierGroupsService(
    db,
  ).getItemModifierGroups({
    itemId,
    workspaceId,
  });

  if (!result) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

itemModifierGroupsRoutes.openapi(attachModifierGroupRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ItemModifierGroupsService(
    db,
  ).attachModifierGroup({
    ...body,
    itemId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.attachment) {
    throw new NotFoundError(
      "menu item or modifier group not found in this workspace",
    );
  }

  return c.json(result, StatusCodes.CREATED);
});

itemModifierGroupsRoutes.openapi(detachModifierGroupRoute, async (c) => {
  const { itemId, groupId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ItemModifierGroupsService(
    db,
  ).detachModifierGroup({
    itemId,
    modifierGroupId: groupId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.attachment) {
    throw new NotFoundError(
      "menu item not found in this workspace, or the group is not attached to it",
    );
  }

  return c.json(result, StatusCodes.OK);
});

export { itemModifierGroupsRoutes };
