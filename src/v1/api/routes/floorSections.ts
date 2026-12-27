import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createSectionResponseSchema,
  createSectionSchema,
  getSectionsResponseSchema,
  reorderSectionsResponseSchema,
  reorderSectionsSchema,
  SectionsService,
  updateSectionResponseSchema,
  updateSectionSchema,
} from "../../../services/sectionsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Floor section routes, mounted in the workspace-scoped zone: both tenant
 * headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. requireLevelPermissions enforces
 * the floor section grants at organizationWorkspace level.
 */
const floorSectionsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getSectionsRoute = createRoute({
  operationId: "getSections",
  method: "get",
  path: "/workspace/floor/sections",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:read",
    }),
  ],
  tags: ["floor"],
  summary: "List the active workspace's floor sections",
  description:
    "Returns every section of the workspace named by the x-workspace-id header in position order (archived ones included; the floor grid read hides them). Requires membership of the workspace's organization and floor:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's sections, position ordered",
      content: {
        "application/json": {
          schema: getSectionsResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:read",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const createSectionRoute = createRoute({
  operationId: "createSection",
  method: "post",
  path: "/workspace/floor/sections",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:section:create",
    }),
  ],
  tags: ["floor"],
  summary: "Create a floor section in the active workspace",
  description:
    "Creates a section in the workspace named by the x-workspace-id header, appended to the end of the current order (max position + 1) unless a position is supplied. The actor is taken from the session; a floor_section.created audit row and a floor.section.created event are written on the same transaction. Requires floor:section:create; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createSectionSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Section created",
      content: {
        "application/json": {
          schema: createSectionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:section:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "The workspace disappeared between the tenant check and the insert",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "A section with that name already exists in the workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const reorderSectionsRoute = createRoute({
  operationId: "reorderSections",
  method: "patch",
  path: "/workspace/floor/sections/reorder",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:section:update",
    }),
  ],
  tags: ["floor"],
  summary: "Reorder the active workspace's floor sections",
  description:
    "Rewrites section positions from a full ordered id list — the client sends every section id of the workspace exactly once, in display order, and positions become 0..n-1. A list that does not match the workspace's current sections (stale view, foreign id, duplicate) is rejected as a conflict, so a reorder never silently drops or resurrects rows. Requires floor:section:update; one floor_section.updated audit row and one floor.section.updated event are written per moved section on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: reorderSectionsSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "The workspace's sections in the new order",
      content: {
        "application/json": {
          schema: reorderSectionsResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:section:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "The id list does not match the workspace's sections",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateSectionRoute = createRoute({
  operationId: "updateSection",
  method: "patch",
  path: "/workspace/floor/sections/{sectionId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:section:update",
    }),
  ],
  tags: ["floor"],
  summary: "Update a floor section of the active workspace",
  description:
    "Updates a section's name and/or position. A no-change request returns the current row without writing an audit row. Requires floor:section:update; a floor_section.updated audit row with the field-level diff and a floor.section.updated event are written on the same transaction. A section of another workspace is indistinguishable from a missing one and reported as not found; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      sectionId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateSectionSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Section updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateSectionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:section:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No section with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "Another section in the workspace already uses that name",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteSectionRoute = createRoute({
  operationId: "deleteSection",
  method: "delete",
  path: "/workspace/floor/sections/{sectionId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:section:delete",
    }),
  ],
  tags: ["floor"],
  summary: "Archive a floor section of the active workspace",
  description:
    "Archives the section (is_active = false) rather than deleting it — its tables keep their assignment and the feed stays readable. Requires floor:section:delete; a floor_section.archived audit row and a floor.section.archived event are written on the same transaction. A section of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      sectionId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Section archived; returns the updated row",
      content: {
        "application/json": {
          schema: updateSectionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:section:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No section with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const restoreSectionRoute = createRoute({
  operationId: "restoreSection",
  method: "post",
  path: "/workspace/floor/sections/{sectionId}/restore",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:section:restore",
    }),
  ],
  tags: ["floor"],
  summary: "Restore an archived floor section of the active workspace",
  description:
    "Restores an archived section (is_active = true) — the un-archive edge of the delete endpoint; its tables reappear on the floor grid through their kept assignment. Already-active sections return the current row without a new audit row. Requires floor:section:restore; a floor_section.restored audit row and a floor.section.restored event are written on the same transaction. A section of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      sectionId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Section restored (or already active); returns the updated row",
      content: {
        "application/json": {
          schema: updateSectionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:section:restore",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No section with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

floorSectionsRoutes.openapi(getSectionsRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new SectionsService(db).getSections({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

floorSectionsRoutes.openapi(createSectionRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new SectionsService(db).createSection({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.section) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

// The reorder route must be registered before the {sectionId} param routes so
// PATCH /sections/reorder is not captured by the param pattern.
floorSectionsRoutes.openapi(reorderSectionsRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new SectionsService(db).reorderSections({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  return c.json(result, StatusCodes.OK);
});

floorSectionsRoutes.openapi(updateSectionRoute, async (c) => {
  const { sectionId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new SectionsService(db).updateSection({
    ...body,
    id: sectionId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.section) {
    throw new NotFoundError("section not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorSectionsRoutes.openapi(deleteSectionRoute, async (c) => {
  const { sectionId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new SectionsService(db).deleteSection({
    id: sectionId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.section) {
    throw new NotFoundError("section not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorSectionsRoutes.openapi(restoreSectionRoute, async (c) => {
  const { sectionId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new SectionsService(db).restoreSection({
    id: sectionId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.section) {
    throw new NotFoundError("section not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { floorSectionsRoutes };
