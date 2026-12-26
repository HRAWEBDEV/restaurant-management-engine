import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createMenuItemResponseSchema,
  createMenuItemSchema,
  getMenuItemsResponseSchema,
  getMenuItemByIdResponseSchema,
  MenuItemsService,
  setSoldOutSchema,
  updateMenuItemImageResponseSchema,
  updateMenuItemResponseSchema,
  updateMenuItemSchema,
} from "../../../services/menuItemsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { AssetStorage } from "../../../utils/assetStorage";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { logger, toError } from "../../../utils/logger";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { createErrorResponse, errorResponseSchema } from "../../utils/apiErrorResponse";

/** MIME types and size limit accepted for menu item images. */
const MENU_ITEM_IMAGE_FILE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
const MENU_ITEM_IMAGE_MAX_SIZE = 2 * 1024 * 1024;

/**
 * Menu item routes, mounted in the workspace-scoped zone: both tenant
 * headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. requireLevelPermissions enforces
 * the catalog item grants at organizationWorkspace level — organization
 * owners (implicit workspace admins) and workspace admins manage the menu,
 * workspace members get 403 until granted. The sold-out toggle is an update
 * (catalog:item:update), matching the plan's 86 permission.
 */
const menuItemsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getMenuItemsQuerySchema = z.object({
  categoryId: z.uuid().optional(),
  active: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional()
    .openapi({
      description: "Filter by the is_active flag: true or false.",
      example: "true",
    }),
  q: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const updateMenuItemImageBodySchema = z.object({
  image: z
    .file()
    .mime([...MENU_ITEM_IMAGE_FILE_TYPES])
    .max(MENU_ITEM_IMAGE_MAX_SIZE)
    // z.file() needs an explicit OpenAPI type for document generation
    .openapi({ type: "string", format: "binary" }),
});

const getMenuItemsRoute = createRoute({
  operationId: "getMenuItems",
  method: "get",
  path: "/workspace/catalog/items",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the active workspace's menu items",
  description:
    "Returns a page of the workspace's items, position first (oldest created breaks ties), optionally narrowed to a category (categoryId), the active flag (active), and a case-insensitive name search (q); limit/offset paginate (limit capped at 100, default 50) and total is the unpaginated match count. Archived items are included unless filtered — this is the back-office read, availability filtering happens in the composite menu read. Requires membership of the workspace's organization and catalog:read.",
  request: {
    headers: tenantHeadersSchema,
    query: getMenuItemsQuerySchema,
  },
  responses: {
    200: {
      description: "The workspace's items, position ordered, with the total",
      content: {
        "application/json": {
          schema: getMenuItemsResponseSchema,
        },
      },
    },
    400: {
      description: "Invalid query parameters",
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
  },
});

const createMenuItemRoute = createRoute({
  operationId: "createMenuItem",
  method: "post",
  path: "/workspace/catalog/items",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Create a menu item in the active workspace",
  description:
    "Creates an item in the workspace named by the x-workspace-id header, appended to the end of its category's order (max position + 1). basePrice is integer minor units (e.g. 1250 = $12.50). A category, tax class, or station id that does not belong to the workspace is reported as not found; a null taxClassId means the workspace's default tax class applies. The actor is taken from the session; a menu_item.created audit row and a catalog.item.created event are written on the same transaction. Requires catalog:item:create.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createMenuItemSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Menu item created",
      content: {
        "application/json": {
          schema: createMenuItemResponseSchema,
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
      description:
        "The workspace disappeared between the tenant check and the insert, or a referenced category/tax class/station is not in this workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const getMenuItemByIdRoute = createRoute({
  operationId: "getMenuItemById",
  method: "get",
  path: "/workspace/catalog/items/{itemId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "Get a menu item of the active workspace",
  description:
    "Returns the item scoped to the workspace named by the x-workspace-id header. An item of another workspace is indistinguishable from a missing one and reported as not found. Requires membership of the workspace's organization and catalog:read.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "The menu item",
      content: {
        "application/json": {
          schema: getMenuItemByIdResponseSchema,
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

const updateMenuItemRoute = createRoute({
  operationId: "updateMenuItem",
  method: "patch",
  path: "/workspace/catalog/items/{itemId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Update a menu item of the active workspace",
  description:
    "Updates an item's name, description, base price (integer minor units), category, tax class, station, and/or active flag. A no-change request returns the current row without writing an audit row. A referenced category/tax class/station id that does not belong to the workspace is reported as not found; a null id clears the reference. Requires catalog:item:update; a menu_item.updated audit row with the field-level diff and a catalog.item.updated event are written on the same transaction. An item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateMenuItemSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Menu item updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateMenuItemResponseSchema,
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
        "No item with that id in the x-workspace-id workspace, or a referenced category/tax class/station is not in this workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateMenuItemImageRoute = createRoute({
  operationId: "updateMenuItemImage",
  method: "put",
  path: "/workspace/catalog/items/{itemId}/image",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Update a menu item's image in the active workspace",
  description:
    "Accepts a multipart form with an image file (png, jpeg, or webp, up to 2 MB), stores it under static/workspaces/{workspaceId}/items, updates the item's image, and deletes the replaced file. The workspace is addressed by the x-workspace-id header and the stored path is relative to static/. Requires catalog:item:update; a menu_item.updated audit row (diff over image) and a catalog.item.updated event are written on the same transaction. An item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "multipart/form-data": {
          schema: updateMenuItemImageBodySchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Menu item image updated",
      content: {
        "application/json": {
          schema: updateMenuItemImageResponseSchema,
        },
      },
    },
    400: {
      description: "Invalid input, or the file is unsupported or too large",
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
      description: "No item with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteMenuItemImageRoute = createRoute({
  operationId: "deleteMenuItemImage",
  method: "delete",
  path: "/workspace/catalog/items/{itemId}/image",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Delete a menu item's image in the active workspace",
  description:
    "Clears the item's image (image = null), deletes the stored file, and returns the removed path. Deleting an item without an image returns the current row without writing an audit row or touching a file. The workspace is addressed by the x-workspace-id header. Requires catalog:item:update; a menu_item.updated audit row (diff over image) and a catalog.item.updated event are written on the same transaction. An item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Menu item image deleted (or already absent)",
      content: {
        "application/json": {
          schema: updateMenuItemImageResponseSchema,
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
      description: "No item with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const archiveMenuItemRoute = createRoute({
  operationId: "archiveMenuItem",
  method: "delete",
  path: "/workspace/catalog/items/{itemId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Archive a menu item of the active workspace",
  description:
    "Archives the item (is_active = false) instead of deleting it, so rows stay referenceable by future orders; archiving an already archived item returns the current row without writing an audit row. Requires catalog:item:delete; a menu_item.archived audit row and a catalog.item.archived event are written on the same transaction. An item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Menu item archived",
      content: {
        "application/json": {
          schema: updateMenuItemResponseSchema,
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
      description: "No item with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const setSoldOutRoute = createRoute({
  operationId: "setSoldOut",
  method: "post",
  path: "/workspace/catalog/items/{itemId}/sold-out",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Mark a menu item sold out (the 86 switch)",
  description:
    "Marks the item sold out, optionally with an auto-expiry moment (until, ISO 8601) — after until passes the item is orderable again without any write; without until it stays sold out until manually restocked. Re-marking with the same expiry returns the current row without writing an audit row. Requires catalog:item:update (the 86 permission); a menu_item.sold_out audit row and a catalog.item.sold_out event — the propagation hook ordering channels subscribe to — are written on the same transaction. An item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: setSoldOutSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Menu item marked sold out",
      content: {
        "application/json": {
          schema: updateMenuItemResponseSchema,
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
      description: "No item with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const restockMenuItemRoute = createRoute({
  operationId: "restockMenuItem",
  method: "delete",
  path: "/workspace/catalog/items/{itemId}/sold-out",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:item:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Restock a menu item (clear the 86 switch)",
  description:
    "Restocks the item, clearing the sold-out flag and its expiry. Restocking an item that is not sold out returns the current row without writing an audit row. Requires catalog:item:update; a menu_item.restocked audit row and a catalog.item.restocked event are written on the same transaction. An item of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      itemId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Menu item restocked",
      content: {
        "application/json": {
          schema: updateMenuItemResponseSchema,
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
      description: "No item with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

menuItemsRoutes.openapi(getMenuItemsRoute, async (c) => {
  const query = c.req.valid("query");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new MenuItemsService(db).getMenuItems({
    filters: { ...query, workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

menuItemsRoutes.openapi(createMenuItemRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new MenuItemsService(db).createMenuItem({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.item) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

menuItemsRoutes.openapi(getMenuItemByIdRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new MenuItemsService(db).getMenuItemById({
    id: itemId,
    workspaceId,
  });

  if (!result.item) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

menuItemsRoutes.openapi(updateMenuItemRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new MenuItemsService(db).updateMenuItem({
    ...body,
    id: itemId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.item) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

menuItemsRoutes.openapi(updateMenuItemImageRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const { image } = c.req.valid("form");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const service = new MenuItemsService(db);

  // Fetched up front so a missing/foreign item fails before a file is
  // written.
  const { item: existing } = await service.getMenuItemById({
    id: itemId,
    workspaceId,
  });

  if (!existing) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  // One instance per request: item images are stored per workspace, so the
  // workspace id is part of the sub path. The header id is UUID-validated by
  // the tenant middleware before it reaches here.
  const itemImageStorage = new AssetStorage({
    subPath: `workspaces/${workspaceId}/items`,
    fileTypes: [...MENU_ITEM_IMAGE_FILE_TYPES],
    maxSize: MENU_ITEM_IMAGE_MAX_SIZE,
  });

  const saveResult = await itemImageStorage.save(image);

  if (!saveResult.ok) {
    return c.json(
      createErrorResponse({ message: saveResult.error }),
      StatusCodes.BAD_REQUEST,
    );
  }

  const { item, previousImage } = await service.updateMenuItemImage({
    id: itemId,
    workspaceId,
    image: saveResult.asset.path,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  // Should not happen after the existence check above, but don't leave the
  // saved file behind if it does.
  if (!item) {
    await itemImageStorage.remove(saveResult.asset.path);
    throw new NotFoundError("menu item not found in this workspace");
  }

  // The new image is committed; a failed removal of the old file must not
  // fail the request, it is only logged.
  if (previousImage) {
    try {
      await itemImageStorage.remove(previousImage);
    } catch (error) {
      logger.error(
        { err: toError(error) },
        "failed to remove previous menu item image",
      );
    }
  }

  return c.json({ item, previousImage }, StatusCodes.OK);
});

menuItemsRoutes.openapi(deleteMenuItemImageRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  // One instance per request: item images are stored per workspace, so the
  // workspace id is part of the sub path. The header id is UUID-validated by
  // the tenant middleware before it reaches here.
  const itemImageStorage = new AssetStorage({
    subPath: `workspaces/${workspaceId}/items`,
    fileTypes: [...MENU_ITEM_IMAGE_FILE_TYPES],
    maxSize: MENU_ITEM_IMAGE_MAX_SIZE,
  });

  const result = await new MenuItemsService(db).deleteMenuItemImage({
    id: itemId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.item) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  // The image is cleared; a failed removal of the file must not fail the
  // request, it is only logged.
  if (result.previousImage) {
    try {
      await itemImageStorage.remove(result.previousImage);
    } catch (error) {
      logger.error(
        { err: toError(error) },
        "failed to remove deleted menu item image",
      );
    }
  }

  return c.json(result, StatusCodes.OK);
});

menuItemsRoutes.openapi(archiveMenuItemRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new MenuItemsService(db).archiveMenuItem({
    id: itemId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.item) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

menuItemsRoutes.openapi(setSoldOutRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new MenuItemsService(db).setSoldOut({
    ...body,
    id: itemId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.item) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

menuItemsRoutes.openapi(restockMenuItemRoute, async (c) => {
  const { itemId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new MenuItemsService(db).restockMenuItem({
    id: itemId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.item) {
    throw new NotFoundError("menu item not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { menuItemsRoutes };
