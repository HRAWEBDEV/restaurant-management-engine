import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  attachChildGroupResponseSchema,
  attachChildGroupSchema,
  createModifierGroupResponseSchema,
  createModifierGroupSchema,
  createModifierResponseSchema,
  createModifierSchema,
  getChildrenResponseSchema,
  getModifierGroupByIdResponseSchema,
  getModifierGroupsResponseSchema,
  getModifiersResponseSchema,
  ModifierGroupsService,
  updateModifierGroupResponseSchema,
  updateModifierGroupSchema,
  updateModifierResponseSchema,
  updateModifierSchema,
} from "../../../services/modifierGroupsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Modifier group routes, mounted in the workspace-scoped zone: both tenant
 * headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. requireLevelPermissions enforces
 * the catalog modifier grants at organizationWorkspace level — organization
 * owners (implicit workspace admins) and workspace admins manage groups,
 * their modifier options, and the nesting graph.
 */
const modifierGroupsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getModifierGroupsRoute = createRoute({
  operationId: "getModifierGroups",
  method: "get",
  path: "/workspace/catalog/modifier-groups",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the active workspace's modifier groups",
  description:
    "Returns every modifier group of the workspace named by the x-workspace-id header, oldest created first — archived ones included; the composite menu read filters by is_active. Requires membership of the workspace's organization and catalog:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's modifier groups",
      content: {
        "application/json": {
          schema: getModifierGroupsResponseSchema,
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

const createModifierGroupRoute = createRoute({
  operationId: "createModifierGroup",
  method: "post",
  path: "/workspace/catalog/modifier-groups",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Create a modifier group in the active workspace",
  description:
    "Creates a reusable choice set ({ name, minSelects?, maxSelects? }) — minSelects > 0 makes the group required, maxSelects null means unlimited. The actor is taken from the session; a modifier_group.created audit row and a catalog.modifier_group.created event are written on the same transaction. Requires catalog:modifier:create; 409 when the name is already used in the workspace or minSelects exceeds maxSelects.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createModifierGroupSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Modifier group created",
      content: {
        "application/json": {
          schema: createModifierGroupResponseSchema,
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
    409: {
      description:
        "A group with that name already exists in the workspace, or minSelects exceeds maxSelects",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateModifierGroupRoute = createRoute({
  operationId: "updateModifierGroup",
  method: "patch",
  path: "/workspace/catalog/modifier-groups/{groupId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Update a modifier group of the active workspace",
  description:
    "Updates the group's name, selection rules, and/or active flag. The merged rules must keep minSelects <= maxSelects, otherwise the request is rejected as a conflict. A no-change request returns the current row without writing an audit row. Requires catalog:modifier:update; a modifier_group.updated audit row with the field-level diff and a catalog.modifier_group.updated event are written on the same transaction. A group of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateModifierGroupSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Modifier group updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateModifierGroupResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:modifier:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No modifier group with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "Another group in the workspace already uses that name, or the merged rules have minSelects exceeding maxSelects",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const archiveModifierGroupRoute = createRoute({
  operationId: "archiveModifierGroup",
  method: "delete",
  path: "/workspace/catalog/modifier-groups/{groupId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Archive a modifier group of the active workspace",
  description:
    "Archives the group (is_active = false) instead of deleting it — attachments and nesting edges stay in place and the composite menu read skips inactive groups; archiving an already archived group returns the current row without writing an audit row. Requires catalog:modifier:delete; a modifier_group.archived audit row and a catalog.modifier_group.archived event are written on the same transaction. A group of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Modifier group archived",
      content: {
        "application/json": {
          schema: updateModifierGroupResponseSchema,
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
      description: "No modifier group with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const getModifiersRoute = createRoute({
  operationId: "getGroupModifiers",
  method: "get",
  path: "/workspace/catalog/modifier-groups/{groupId}/modifiers",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the modifiers of a modifier group",
  description:
    "Returns every modifier of the group, position first (oldest created breaks ties) — archived ones included; the composite menu read filters by is_active. Requires membership of the workspace's organization and catalog:read; a group of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "The group's modifiers, position ordered",
      content: {
        "application/json": {
          schema: getModifiersResponseSchema,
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
      description: "No modifier group with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const createModifierRoute = createRoute({
  operationId: "createModifier",
  method: "post",
  path: "/workspace/catalog/modifier-groups/{groupId}/modifiers",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Create a modifier on a modifier group",
  description:
    "Creates a selectable option ({ name, priceDelta }) with a signed price delta in integer minor units — negative deltas are legal; the resolved price clamps at resolution time. Appended at max position + 1. The actor is taken from the session; a modifier.created audit row and a catalog.modifier.created event are written on the same transaction. Requires catalog:modifier:create; 404 when the group is not in this workspace; 409 when the name is already used in the group.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createModifierSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Modifier created",
      content: {
        "application/json": {
          schema: createModifierResponseSchema,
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
      description: "No modifier group with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "A modifier with that name already exists in the group",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateModifierRoute = createRoute({
  operationId: "updateModifier",
  method: "patch",
  path: "/workspace/catalog/modifier-groups/{groupId}/modifiers/{modifierId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:update",
    }),
  ],
  tags: ["catalog"],
  summary: "Update a modifier of a modifier group",
  description:
    "Updates the modifier's name, price delta, and/or active flag. A no-change request returns the current row without writing an audit row. Requires catalog:modifier:update; a modifier.updated audit row with the field-level diff and a catalog.modifier.updated event are written on the same transaction. A modifier of another group is indistinguishable from a missing one and reported as not found; a name already used in the group is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
      modifierId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateModifierSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Modifier updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateModifierResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant catalog:modifier:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No modifier group with that id in the x-workspace-id workspace, or no such modifier on it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "Another modifier in the group already uses that name",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const archiveModifierRoute = createRoute({
  operationId: "archiveModifier",
  method: "delete",
  path: "/workspace/catalog/modifier-groups/{groupId}/modifiers/{modifierId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Archive a modifier of a modifier group",
  description:
    "Archives the modifier (is_active = false) instead of deleting it, so rows stay referenceable by future orders; archiving an already archived modifier returns the current row without writing an audit row. Requires catalog:modifier:delete; a modifier.archived audit row and a catalog.modifier.archived event are written on the same transaction. A modifier of another group is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
      modifierId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Modifier archived",
      content: {
        "application/json": {
          schema: updateModifierResponseSchema,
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
        "No modifier group with that id in the x-workspace-id workspace, or no such modifier on it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const getChildrenRoute = createRoute({
  operationId: "getChildModifierGroups",
  method: "get",
  path: "/workspace/catalog/modifier-groups/{groupId}/children",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:read",
    }),
  ],
  tags: ["catalog"],
  summary: "List the nested children of a modifier group",
  description:
    "Returns the group's nested child groups with their nesting rows, position first (oldest created breaks ties) — the sub-choices revealed when the parent's modifiers are selected. Requires membership of the workspace's organization and catalog:read; a group of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "The group's children, position ordered, with their rows",
      content: {
        "application/json": {
          schema: getChildrenResponseSchema,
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
      description: "No modifier group with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const attachChildRoute = createRoute({
  operationId: "attachChildModifierGroup",
  method: "post",
  path: "/workspace/catalog/modifier-groups/{groupId}/children",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:create",
    }),
  ],
  tags: ["catalog"],
  summary: "Nest a modifier group under another",
  description:
    "Nests { childGroupId } under the parent group — selecting the child's modifiers reveals the sub-choice in the resolved tree. Guards on write, each rejected as a conflict: a group cannot nest itself, cycles are rejected, nesting chains stay at or below three groups, and the same pair can only be nested once. Requires catalog:modifier:create; a modifier_group.nested audit row (entity: the child group, summary naming both sides) and a catalog.modifier_group.nested event are written on the same transaction. Either group outside this workspace is reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: attachChildGroupSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Child group nested",
      content: {
        "application/json": {
          schema: attachChildGroupResponseSchema,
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
        "No parent or child group with those ids in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "Self-nesting, a cycle, a chain past the depth cap, or an already nested pair",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const detachChildRoute = createRoute({
  operationId: "detachChildModifierGroup",
  method: "delete",
  path: "/workspace/catalog/modifier-groups/{groupId}/children/{childGroupId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "catalog:modifier:delete",
    }),
  ],
  tags: ["catalog"],
  summary: "Unnest a child group from its parent",
  description:
    "Removes the nesting edge between the two groups. Requires catalog:modifier:delete; a modifier_group.unnested audit row (entity: the child group, summary naming both sides) and a catalog.modifier_group.unnested event are written on the same transaction. A missing parent or edge is reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      groupId: z.uuid(),
      childGroupId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Child group unnested; returns the removed edge",
      content: {
        "application/json": {
          schema: attachChildGroupResponseSchema,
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
        "No parent group with that id in the x-workspace-id workspace, or the child is not nested under it",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

modifierGroupsRoutes.openapi(getModifierGroupsRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new ModifierGroupsService(db).getModifierGroups({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

modifierGroupsRoutes.openapi(createModifierGroupRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ModifierGroupsService(db).createModifierGroup({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.modifierGroup) {
    throw new NotFoundError("workspace not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

modifierGroupsRoutes.openapi(updateModifierGroupRoute, async (c) => {
  const { groupId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ModifierGroupsService(db).updateModifierGroup({
    ...body,
    id: groupId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.modifierGroup) {
    throw new NotFoundError("modifier group not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

modifierGroupsRoutes.openapi(archiveModifierGroupRoute, async (c) => {
  const { groupId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ModifierGroupsService(db).archiveModifierGroup({
    id: groupId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.modifierGroup) {
    throw new NotFoundError("modifier group not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

modifierGroupsRoutes.openapi(getModifiersRoute, async (c) => {
  const { groupId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new ModifierGroupsService(db).getModifiers({
    modifierGroupId: groupId,
    workspaceId,
  });

  if (!result) {
    throw new NotFoundError("modifier group not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

modifierGroupsRoutes.openapi(createModifierRoute, async (c) => {
  const { groupId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ModifierGroupsService(db).createModifier({
    ...body,
    modifierGroupId: groupId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.modifier) {
    throw new NotFoundError("modifier group not found in this workspace");
  }

  return c.json(result, StatusCodes.CREATED);
});

modifierGroupsRoutes.openapi(updateModifierRoute, async (c) => {
  const { groupId, modifierId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ModifierGroupsService(db).updateModifier({
    ...body,
    modifierGroupId: groupId,
    modifierId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.modifier) {
    throw new NotFoundError("modifier group or modifier not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

modifierGroupsRoutes.openapi(archiveModifierRoute, async (c) => {
  const { groupId, modifierId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ModifierGroupsService(db).archiveModifier({
    modifierGroupId: groupId,
    modifierId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.modifier) {
    throw new NotFoundError("modifier group or modifier not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

modifierGroupsRoutes.openapi(getChildrenRoute, async (c) => {
  const { groupId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new ModifierGroupsService(db).getChildren({
    parentGroupId: groupId,
    workspaceId,
  });

  if (!result) {
    throw new NotFoundError("modifier group not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

modifierGroupsRoutes.openapi(attachChildRoute, async (c) => {
  const { groupId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ModifierGroupsService(db).attachChildGroup({
    ...body,
    parentGroupId: groupId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.nesting) {
    throw new NotFoundError(
      "parent or child modifier group not found in this workspace",
    );
  }

  return c.json(result, StatusCodes.CREATED);
});

modifierGroupsRoutes.openapi(detachChildRoute, async (c) => {
  const { groupId, childGroupId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ModifierGroupsService(db).detachChildGroup({
    parentGroupId: groupId,
    childGroupId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.nesting) {
    throw new NotFoundError(
      "parent modifier group not found in this workspace, or the child is not nested under it",
    );
  }

  return c.json(result, StatusCodes.OK);
});

export { modifierGroupsRoutes };
