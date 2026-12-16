import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createIngredientResponseSchema,
  createIngredientSchema,
  getIngredientsResponseSchema,
  IngredientsService,
  updateIngredientResponseSchema,
  updateIngredientSchema,
} from "../../../services/ingredientsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Ingredient routes, workspace-scoped like the catalog mounts: both tenant
 * headers are required and the workspace is addressed only through the
 * x-workspace-id header. requireLevelPermissions enforces the inventory
 * grants at organizationWorkspace level — organization owners (implicit
 * workspace admins) and workspace admins manage ingredients; workspace
 * members get 403 until granted.
 */
const inventoryIngredientsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getIngredientsRoute = createRoute({
  operationId: "getIngredients",
  method: "get",
  path: "/workspace/inventory/ingredients",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "List the active workspace's ingredients",
  description:
    "Returns every ingredient of the workspace named by the x-workspace-id header in name order, archived ones included — this is the back-office read. Requires membership of the workspace's organization and inventory:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's ingredients, name ordered",
      content: {
        "application/json": {
          schema: getIngredientsResponseSchema,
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

const createIngredientRoute = createRoute({
  operationId: "createIngredient",
  method: "post",
  path: "/workspace/inventory/ingredients",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:ingredient:create",
    }),
  ],
  tags: ["inventory"],
  summary: "Create an ingredient in the active workspace",
  description:
    "Creates an ingredient in the workspace named by the x-workspace-id header. cost_per_base_unit is the last known cost in integer minor units (recipe versions snapshot it). The actor is taken from the session and an ingredient.created audit row plus an inventory.ingredient.created event are written on the same transaction. Requires inventory:ingredient:create; a name already used in the workspace and an unknown supplier are rejected.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createIngredientSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Ingredient created",
      content: {
        "application/json": {
          schema: createIngredientResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:ingredient:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "The workspace disappeared between the tenant check and the insert, or the supplier is unknown in this workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "An ingredient with that name already exists in the workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateIngredientRoute = createRoute({
  operationId: "updateIngredient",
  method: "patch",
  path: "/workspace/inventory/ingredients/{ingredientId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:ingredient:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Update an ingredient of the active workspace",
  description:
    "Updates an ingredient's name, base unit, cost, supplier, and/or active flag. A no-change request returns the current row without writing an audit row. Changing the base unit reinterprets the whole ledger, so it is rejected as a conflict while any stock movement exists. Requires inventory:ingredient:update; an ingredient.updated audit row with the field-level diff plus an inventory.ingredient.updated event are written on the same transaction. An ingredient of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      ingredientId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateIngredientSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Ingredient updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateIngredientResponseSchema,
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
      description:
        "No ingredient with that id in the x-workspace-id workspace, or the supplier is unknown",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "Another ingredient already uses that name, or the base unit would change while movements exist",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteIngredientRoute = createRoute({
  operationId: "deleteIngredient",
  method: "delete",
  path: "/workspace/inventory/ingredients/{ingredientId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:ingredient:delete",
    }),
  ],
  tags: ["inventory"],
  summary: "Delete an ingredient, or archive it when referenced",
  description:
    "Deletes the ingredient when nothing references it. When any stock movement, recipe line, purchase order line, or count line still points at it, the ingredient is archived instead (is_active = false) so the ledger and its references stay intact — the response row shows which happened through its is_active flag. Requires inventory:ingredient:delete; the matching audit row and event are written on the same transaction. Archiving an already archived ingredient returns the current row without writing an audit row.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      ingredientId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Ingredient deleted or archived",
      content: {
        "application/json": {
          schema: updateIngredientResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:ingredient:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No ingredient with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventoryIngredientsRoutes.openapi(getIngredientsRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new IngredientsService(db).getIngredients({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

inventoryIngredientsRoutes.openapi(createIngredientRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new IngredientsService(db).createIngredient({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.ingredient) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

inventoryIngredientsRoutes.openapi(updateIngredientRoute, async (c) => {
  const { ingredientId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new IngredientsService(db).updateIngredient({
    ...body,
    id: ingredientId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.ingredient) {
    throw new NotFoundError("ingredient not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

inventoryIngredientsRoutes.openapi(deleteIngredientRoute, async (c) => {
  const { ingredientId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new IngredientsService(db).deleteIngredient({
    id: ingredientId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.ingredient) {
    throw new NotFoundError("ingredient not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { inventoryIngredientsRoutes };
