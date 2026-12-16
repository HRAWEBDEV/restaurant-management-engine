import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createItemVariantResponseSchema,
  createItemVariantSchema,
  getItemVariantsResponseSchema,
  ItemVariantsService,
  updateItemVariantResponseSchema,
  updateItemVariantSchema,
} from "../../../services/itemVariantsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Item variant routes, mounted in the workspace-scoped zone: both tenant
 * headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. Variants manage their parent item,
 * so mutations check the item grants at organizationWorkspace level
 * (catalog:item:create / :update / :delete) and reads check catalog:read.
 */
const itemVariantsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getItemVariantsRoute = createRoute({
  operationId: "getItemVariants",
  method: "get",
  path: "/workspace/catalog/items/{itemId}/variants",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the variants of a menu item",
  description:
    "Returns every variant of the item, position first (oldest created breaks ties). Requires membership of the workspace's organization and catalog:read; an item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "The item's variants, position ordered",
      content: {
        "application/json": {
          schema: getItemVariantsResponseSchema,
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

const createItemVariantRoute = createRoute({
  operationId: "createItemVariant",
  method: "post",
  path: "/workspace/catalog/items/{itemId}/variants",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Create a variant on a menu item",
  description:
    "Creates a named variant ({ name, priceDelta, isDefault? }) with a signed price delta in integer minor units — negative deltas are legal; the resolved price is clamped at resolution time. The item's first variant is always the default; isDefault: true promotes the new variant and demotes the previous default on the same transaction. The actor is taken from the session; an item_variant.created audit row and a catalog.item_variant.created event are written on the same transaction. Requires catalog:item:create; a name already used by another variant of the item is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createItemVariantSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Variant created",
      content: {
        "application/json": {
          schema: createItemVariantResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:item:create",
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
    409: {
      description: "A variant with that name already exists on the item",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateItemVariantRoute = createRoute({
  operationId: "updateItemVariant",
  method: "patch",
  path: "/workspace/catalog/items/{itemId}/variants/{variantId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Update a variant of a menu item",
  description:
    "Updates the variant's name, price delta, and/or default flag. Setting isDefault: true promotes the variant and demotes the previous default on the same transaction; setting isDefault: false on the current default is rejected as a conflict (promote another variant instead, so the item never loses its default while variants remain). A no-change request returns the current row without writing an audit row. Requires catalog:item:update; an item_variant.updated audit row with the field-level diff and a catalog.item_variant.updated event are written on the same transaction. A variant of another item is indistinguishable from a missing one and reported as not found; a name already used by another variant of the item is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
      variantId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateItemVariantSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Variant updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateItemVariantResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:item:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No item with that id in the x-workspace-id workspace, or no such variant on it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "Another variant on the item already uses that name, or the caller tried to unset the default on the current default variant",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteItemVariantRoute = createRoute({
  operationId: "deleteItemVariant",
  method: "delete",
  path: "/workspace/catalog/items/{itemId}/variants/{variantId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Delete a variant of a menu item",
  description:
    "Hard-deletes the variant (variants carry no archive flag). When the deleted variant was the item's default, the oldest remaining variant is promoted on the same transaction with its own audit row and event; with no remaining variant the item is left without a default until one is created. Requires catalog:item:delete; an item_variant.deleted audit row and a catalog.item_variant.deleted event are written on the same transaction. A variant of another item is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
      variantId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Variant deleted; returns the removed row",
      content: {
        "application/json": {
          schema: updateItemVariantResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:item:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No item with that id in the x-workspace-id workspace, or no such variant on it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

itemVariantsRoutes.openapi(getItemVariantsRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new ItemVariantsService(db).getItemVariants({
    itemId,
    workspaceId,
  });

  if (!result) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

itemVariantsRoutes.openapi(createItemVariantRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ItemVariantsService(db).createItemVariant({
    ...body,
    itemId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.variant) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.CREATED);
});

itemVariantsRoutes.openapi(updateItemVariantRoute, async (c) => {
  const { itemId, variantId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ItemVariantsService(db).updateItemVariant({
    ...body,
    itemId,
    variantId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.variant) {
    throw new NotFoundError("menu item or variant not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

itemVariantsRoutes.openapi(deleteItemVariantRoute, async (c) => {
  const { itemId, variantId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ItemVariantsService(db).deleteItemVariant({
    itemId,
    variantId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.variant) {
    throw new NotFoundError("menu item or variant not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { itemVariantsRoutes };
