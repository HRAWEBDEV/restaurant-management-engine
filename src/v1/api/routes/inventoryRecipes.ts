import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createRecipeResponseSchema,
  createRecipeSchema,
  getRecipeByIdResponseSchema,
  getRecipesResponseSchema,
  RecipesService,
  updateRecipeResponseSchema,
  updateRecipeSchema,
} from "../../../services/recipesService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Recipe routes — the bills of materials behind menu items. Creation and
 * revision are guarded by inventory:recipe:create / inventory:recipe:update
 * at organizationWorkspace level; reads take inventory:read. Editing never
 * mutates a version — PATCH inserts the next version row of the scope.
 */
const inventoryRecipesRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getRecipesQuerySchema = z.object({
  menuItemId: z.uuid().optional(),
  variantId: z.uuid().optional(),
});

const getRecipesRoute = createRoute({
  operationId: "getRecipes",
  method: "get",
  path: "/workspace/inventory/recipes",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "List recipe versions of the active workspace",
  description:
    "Without menuItemId: the workspace's current recipe versions only (every item/variant scope), item-name ordered. With menuItemId: every version of that item's recipe scopes, newest version first; variantId narrows to one scope. Line details live on the by-id read. Requires membership of the workspace's organization and inventory:read.",
  request: {
    headers: tenantHeadersSchema,
    query: getRecipesQuerySchema,
  },
  responses: {
    200: {
      description: "The workspace's recipe versions",
      content: {
        "application/json": {
          schema: getRecipesResponseSchema,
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

const createRecipeRoute = createRoute({
  operationId: "createRecipe",
  method: "post",
  path: "/workspace/inventory/recipes",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:recipe:create",
    }),
  ],
  tags: ["inventory"],
  summary: "Create a recipe version for a menu item",
  description:
    "Creates the next recipe version for the item/variant scope (variantId null/omitted applies to all variants): version = max + 1 and is_current flips from the previous current row, so historical orders keep resolving against the version that was live when they happened. yield_qty is the portions one batch produces. Every line snapshots the ingredient's cost at creation (integer minor units) and must carry a unit the workspace can explicitly convert to the ingredient's base unit. The item, optional variant, and every ingredient must belong to the workspace; an ingredient may appear on at most one line. Requires inventory:recipe:create; a recipe.created audit row and an inventory.recipe.created event are written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createRecipeSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Recipe version created",
      content: {
        "application/json": {
          schema: createRecipeResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:recipe:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "The workspace disappeared between the tenant check and the insert, or the item/variant/an ingredient is unknown in this workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "A duplicate line ingredient, or a line unit without a declared conversion to the ingredient's base unit",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const getRecipeRoute = createRoute({
  operationId: "getRecipe",
  method: "get",
  path: "/workspace/inventory/recipes/{recipeId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "Read a recipe version with its lines",
  description:
    "Returns the recipe version with its BOM lines (ingredient names joined in), scoped through the parent item's workspace. With version=N, the addressed row's scope is read at that version instead — the history read (clients that only know the current version id can page through an item's recipe history). A recipe of another workspace is indistinguishable from a missing one and reported as not found. Requires inventory:read.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      recipeId: z.uuid(),
    }),
    query: z.object({
      version: z.coerce.number().int().positive().optional(),
    }),
  },
  responses: {
    200: {
      description: "The recipe version with its lines",
      content: {
        "application/json": {
          schema: getRecipeByIdResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:read",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No recipe with that id (or no such version of its scope) in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateRecipeRoute = createRoute({
  operationId: "updateRecipe",
  method: "patch",
  path: "/workspace/inventory/recipes/{recipeId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:recipe:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Revise a recipe — inserts the next version",
  description:
    "Revises the recipe by inserting the next version of the addressed row's scope: omitted fields clone the addressed version (ingredients omitted clones its lines, yieldQty omitted keeps it), the new row becomes the current one, and the old versions stay untouched for historical COGS. Validations match create (workspace-scoped item/variant/ingredients, explicit unit conversions, at most one line per ingredient). Requires inventory:recipe:update; a recipe.updated audit row and an inventory.recipe.updated event (keyed on the new version row) are written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      recipeId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateRecipeSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "The new recipe version with its lines",
      content: {
        "application/json": {
          schema: updateRecipeResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:recipe:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No recipe with that id in the x-workspace-id workspace, or the item/variant/an ingredient is unknown",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "A duplicate line ingredient, or a line unit without a declared conversion to the ingredient's base unit",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventoryRecipesRoutes.openapi(getRecipesRoute, async (c) => {
  const query = c.req.valid("query");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new RecipesService(db).getRecipes({
    filters: { workspaceId, ...query },
  });

  return c.json(result, StatusCodes.OK);
});

inventoryRecipesRoutes.openapi(createRecipeRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new RecipesService(db).createRecipe({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.recipe) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

inventoryRecipesRoutes.openapi(getRecipeRoute, async (c) => {
  const { recipeId } = c.req.valid("param");
  const { version } = c.req.valid("query");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new RecipesService(db).getRecipeById({
    id: recipeId,
    workspaceId,
    version,
  });

  if (!result.recipe) {
    throw new NotFoundError("recipe not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

inventoryRecipesRoutes.openapi(updateRecipeRoute, async (c) => {
  const { recipeId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new RecipesService(db).updateRecipe({
    ...body,
    id: recipeId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.recipe) {
    throw new NotFoundError("recipe not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { inventoryRecipesRoutes };
