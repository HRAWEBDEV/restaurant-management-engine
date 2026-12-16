import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  ModifierIngredientLinksService,
  replaceModifierLinksResponseSchema,
  replaceModifierLinksSchema,
} from "../../../services/modifierIngredientLinksService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Modifier depletion link routes — what a modifier selection consumes from
 * stock (scope item 56). The PUT carries the modifier's whole depletion
 * set; guarded by inventory:recipe:update (BOM management) at
 * organizationWorkspace level, mirroring the catalog mounts.
 */
const inventoryModifierLinksRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const replaceModifierLinksRoute = createRoute({
  operationId: "replaceModifierLinks",
  method: "put",
  path: "/workspace/inventory/modifiers/{modifierId}/ingredients",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:recipe:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Replace a modifier's depletion set",
  description:
    "Replaces the modifier's ingredient depletion set from a full list — rows in the list replace the current set entirely, and an empty list clears it. Every ingredient must belong to the workspace and carry a unit with an explicit conversion to the ingredient's base unit; an ingredient may appear at most once. The modifier must belong to the workspace through its group. Requires inventory:recipe:update; one modifier_ingredient_link.updated audit row (anchored on the modifier) and one inventory.modifier_ingredient.updated event are written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      modifierId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: replaceModifierLinksSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "The modifier's depletion set after the replace",
      content: {
        "application/json": {
          schema: replaceModifierLinksResponseSchema,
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
        "No modifier with that id in the x-workspace-id workspace, or an ingredient is unknown in it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "A duplicate ingredient, or a link unit without a declared conversion to the ingredient's base unit",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventoryModifierLinksRoutes.openapi(replaceModifierLinksRoute, async (c) => {
  const { modifierId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result =
    await new ModifierIngredientLinksService(db).replaceModifierIngredientLinks(
      {
        ...body,
        modifierId,
        workspaceId,
        // Always from the session; never from the request body.
        userId: user.id,
      },
    );

  if (!result.links) {
    throw new NotFoundError("modifier not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { inventoryModifierLinksRoutes };
