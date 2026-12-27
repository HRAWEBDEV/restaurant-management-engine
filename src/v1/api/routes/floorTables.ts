import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createTableResponseSchema,
  createTableSchema,
  getFloorGridResponseSchema,
  getTableByIdResponseSchema,
  getTablesResponseSchema,
  mergeTablesSchema,
  saveLayoutResponseSchema,
  saveLayoutSchema,
  seatTableSchema,
  TablesService,
  transitionTableStateSchema,
  updateTableResponseSchema,
  updateTableSchema,
} from "../../../services/tablesService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Floor table routes, mounted in the workspace-scoped zone: both tenant
 * headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. requireLevelPermissions enforces
 * the floor table grants at organizationWorkspace level. The state machine
 * runs service-side: every transition appends a table_state_history row and
 * emits its event; illegal moves are 409s.
 */
const floorTablesRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getFloorGridRoute = createRoute({
  operationId: "getFloorGrid",
  method: "get",
  path: "/workspace/floor",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:read",
    }),
  ],
  tags: ["floor"],
  summary: "Read the active workspace's floor grid",
  description:
    "Returns the operational floor grid: active sections (position order) each with their active, unmerged tables, plus active unsectioned tables at the root. Merged children are hidden under their parent until a split restores them. Requires membership of the workspace's organization and floor:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The floor grid",
      content: {
        "application/json": {
          schema: getFloorGridResponseSchema,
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

const getTablesRoute = createRoute({
  operationId: "getTables",
  method: "get",
  path: "/workspace/floor/tables",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:read",
    }),
  ],
  tags: ["floor"],
  summary: "List the active workspace's tables",
  description:
    "Returns every table of the workspace named by the x-workspace-id header, including archived and merged rows (the grid read applies the operational hiding). Requires floor:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's tables",
      content: {
        "application/json": {
          schema: getTablesResponseSchema,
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

const createTableRoute = createRoute({
  operationId: "createTable",
  method: "post",
  path: "/workspace/floor/tables",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:create",
    }),
  ],
  tags: ["floor"],
  summary: "Create a table in the active workspace",
  description:
    "Creates a table starting in the free state; the section, when supplied, must belong to the workspace. The actor is taken from the session; a floor_table.created audit row, the creation state-history row, and a floor.table.created event are written on the same transaction. Requires floor:table:create; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createTableSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Table created",
      content: {
        "application/json": {
          schema: createTableResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "The workspace or the supplied section does not exist",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "A table with that name already exists in the workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const getTableRoute = createRoute({
  operationId: "getTable",
  method: "get",
  path: "/workspace/floor/tables/{tableId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:read",
    }),
  ],
  tags: ["floor"],
  summary: "Read a table of the active workspace",
  description:
    "Returns a single table scoped to the x-workspace-id workspace. Requires floor:read; a table of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      tableId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "The table",
      content: {
        "application/json": {
          schema: getTableByIdResponseSchema,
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
    404: {
      description: "No table with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateTableRoute = createRoute({
  operationId: "updateTable",
  method: "patch",
  path: "/workspace/floor/tables/{tableId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:update",
    }),
  ],
  tags: ["floor"],
  summary: "Update a table of the active workspace",
  description:
    "Updates a table's name, seat count, section, and/or layout position. A no-change request returns the current row without writing an audit row. Requires floor:table:update; a floor_table.updated audit row with the field-level diff and a floor.table.updated event are written on the same transaction. A table of another workspace is indistinguishable from a missing one and reported as not found; a name already used in the workspace is rejected as a conflict.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      tableId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateTableSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Table updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateTableResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No table (or supplied section) with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "Another table in the workspace already uses that name",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteTableRoute = createRoute({
  operationId: "deleteTable",
  method: "delete",
  path: "/workspace/floor/tables/{tableId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:delete",
    }),
  ],
  tags: ["floor"],
  summary: "Archive a table of the active workspace",
  description:
    "Archives the table (is_active = false) rather than deleting it — order references and state history stay readable. Only a free table with nothing merged into it can be archived. Requires floor:table:delete; a floor_table.archived audit row and a floor.table.archived event are written on the same transaction. A table of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      tableId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Table archived; returns the updated row",
      content: {
        "application/json": {
          schema: updateTableResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No table with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "The table is not free (clean it first) or has tables merged into it (split first)",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const restoreTableRoute = createRoute({
  operationId: "restoreTable",
  method: "post",
  path: "/workspace/floor/tables/{tableId}/restore",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:restore",
    }),
  ],
  tags: ["floor"],
  summary: "Restore an archived table of the active workspace",
  description:
    "Restores an archived table (is_active = true) — the un-archive edge of the delete endpoint; the table reappears on the floor grid in the state it carried when archived (always free). Already-active tables return the current row without a new audit row, and a table that was archived while merged stays blocked until a split restores it. Requires floor:table:restore; a floor_table.restored audit row and a floor.table.restored event are written on the same transaction. A table of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      tableId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Table restored (or already active); returns the updated row",
      content: {
        "application/json": {
          schema: updateTableResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:restore",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No table with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "The table was archived while merged into another table",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const saveLayoutRoute = createRoute({
  operationId: "saveLayout",
  method: "put",
  path: "/workspace/floor/layout",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:update",
    }),
  ],
  tags: ["floor"],
  summary: "Bulk-save the floor grid layout",
  description:
    "Saves pos_x/pos_y for the supplied tables in one call; every table must belong to the x-workspace-id workspace — one unknown id fails the whole save. Only actually-moved tables write audit rows and floor.table.updated events. Requires floor:table:update.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: saveLayoutSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "The updated (or unchanged) table rows",
      content: {
        "application/json": {
          schema: saveLayoutResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "The workspace or one of the tables does not exist",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const transitionTableStateRoute = createRoute({
  operationId: "transitionTableState",
  method: "post",
  path: "/workspace/floor/tables/{tableId}/state",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:update",
    }),
  ],
  tags: ["floor"],
  summary: "Move a table along the state machine",
  description:
    "Applies a state transition ({ to, reason? }): free -> seated -> ordered -> bill_requested -> dirty -> free, with the exceptional seated -> free walk-out edge that requires a reason. The ordered and bill_requested edges arrive with the order engine (Phase 4); payment settlement (Phase 6) drives dirty. Illegal transitions and transitions on merged children are rejected as conflicts. Every applied transition appends a table_state_history row, writes a floor_table.state_changed audit row, and emits floor.table.state_changed. Requires floor:table:update.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      tableId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: transitionTableStateSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Transition applied; returns the updated table",
      content: {
        "application/json": {
          schema: updateTableResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No table with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "Illegal transition from the current state, a missing walk-out reason, or the table is merged",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const seatTableRoute = createRoute({
  operationId: "seatTable",
  method: "post",
  path: "/workspace/floor/tables/{tableId}/seat",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:update",
    }),
  ],
  tags: ["floor"],
  summary: "Seat a walk-in party at a table",
  description:
    "Walk-in seating ({ partySize }): the only route into the seated state, legal from free only. A merged child cannot be seated. Appends the state-history row, writes a floor_table.seated audit row, and emits floor.table.seated. Requires floor:table:update. For reservations use the reservation seat endpoint, which also enforces capacity.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      tableId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: seatTableSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Table seated; returns the updated table",
      content: {
        "application/json": {
          schema: updateTableResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No table with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "The table is merged or not free",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const mergeTablesRoute = createRoute({
  operationId: "mergeTables",
  method: "post",
  path: "/workspace/floor/tables/{tableId}/merge",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:merge",
    }),
  ],
  tags: ["floor"],
  summary: "Merge tables into a parent",
  description:
    "Points merged_into_id at the parent for the supplied child tables — they disappear from the grid and cannot be seated or transitioned until a split restores them. Children must be free, active, unmerged, and must not carry their own merged children. History rows record the structural change per child; floor.table.merged events fire per child. Requires floor:table:merge.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      tableId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: mergeTablesSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Merge applied; returns the parent table",
      content: {
        "application/json": {
          schema: updateTableResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:merge",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No parent table with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "A child is missing, not free, merged, archived, or the parent is itself merged or archived",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const splitTableRoute = createRoute({
  operationId: "splitTable",
  method: "post",
  path: "/workspace/floor/tables/{tableId}/split",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:table:split",
    }),
  ],
  tags: ["floor"],
  summary: "Split a merge parent back into its tables",
  description:
    "Clears merged_into_id on every child pointing at the table, restoring them to the grid. A table with nothing merged into it is rejected as a conflict. History rows record the structural change per child; floor.table.split events fire per child. Requires floor:table:split.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      tableId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Split applied; returns the parent table",
      content: {
        "application/json": {
          schema: updateTableResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:table:split",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No table with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "No tables are merged into this table",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

floorTablesRoutes.openapi(getFloorGridRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new TablesService(db).getFloorGrid({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(getTablesRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new TablesService(db).getTables({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(createTableRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).createTable({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.table) {
    throw new NotFoundError("workspace or section not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

floorTablesRoutes.openapi(getTableRoute, async (c) => {
  const { tableId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new TablesService(db).getTableById({
    id: tableId,
    workspaceId,
  });

  if (!result.table) {
    throw new NotFoundError("table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(updateTableRoute, async (c) => {
  const { tableId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).updateTable({
    ...body,
    id: tableId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.table) {
    throw new NotFoundError("table or section not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(deleteTableRoute, async (c) => {
  const { tableId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).deleteTable({
    id: tableId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.table) {
    throw new NotFoundError("table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(restoreTableRoute, async (c) => {
  const { tableId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).restoreTable({
    id: tableId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.table) {
    throw new NotFoundError("table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(saveLayoutRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).saveLayout({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (result.tables.length === 0) {
    throw new NotFoundError("workspace or one of the tables not found");
  }

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(transitionTableStateRoute, async (c) => {
  const { tableId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).transitionTableState({
    ...body,
    id: tableId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.table) {
    throw new NotFoundError("table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(seatTableRoute, async (c) => {
  const { tableId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).seatTable({
    ...body,
    id: tableId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.table) {
    throw new NotFoundError("table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(mergeTablesRoute, async (c) => {
  const { tableId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).mergeTables({
    ...body,
    id: tableId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.table) {
    throw new NotFoundError("table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorTablesRoutes.openapi(splitTableRoute, async (c) => {
  const { tableId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new TablesService(db).splitTable({
    id: tableId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.table) {
    throw new NotFoundError("table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { floorTablesRoutes };
