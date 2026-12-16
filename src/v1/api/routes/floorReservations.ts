import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createReservationResponseSchema,
  createReservationSchema,
  getReservationByIdResponseSchema,
  getReservationsResponseSchema,
  ReservationsService,
  seatReservationSchema,
  updateReservationResponseSchema,
  updateReservationSchema,
} from "../../../services/reservationsService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Floor reservation routes, mounted in the workspace-scoped zone: both
 * tenant headers are required — organizationMemberMiddleware resolves the
 * organization membership and workspaceRoleMiddleware the effective
 * workspace role before the handler runs — and the workspace is addressed
 * only through the x-workspace-id header. requireLevelPermissions enforces
 * the floor reservation grants at organizationWorkspace level. Status moves
 * follow the lifecycle map service-side; the seat endpoint bridges into the
 * table state machine.
 */
const floorReservationsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getReservationsRoute = createRoute({
  operationId: "getReservations",
  method: "get",
  path: "/workspace/floor/reservations",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:read",
    }),
  ],
  tags: ["floor"],
  summary: "List the active workspace's reservations",
  description:
    "Returns every reservation of the workspace named by the x-workspace-id header, earliest scheduled first. Requires membership of the workspace's organization and floor:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's reservations",
      content: {
        "application/json": {
          schema: getReservationsResponseSchema,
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

const createReservationRoute = createRoute({
  operationId: "createReservation",
  method: "post",
  path: "/workspace/floor/reservations",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:reservation:create",
    }),
  ],
  tags: ["floor"],
  summary: "Create a reservation in the active workspace",
  description:
    "Creates a pending reservation; the table, when pre-assigned, must belong to the workspace. The actor is taken from the session and recorded as the creator; a reservation.created audit row and a floor.reservation.created event are written on the same transaction. Requires floor:reservation:create.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createReservationSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Reservation created",
      content: {
        "application/json": {
          schema: createReservationResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:reservation:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "The workspace or the supplied table does not exist",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const getReservationRoute = createRoute({
  operationId: "getReservation",
  method: "get",
  path: "/workspace/floor/reservations/{reservationId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:read",
    }),
  ],
  tags: ["floor"],
  summary: "Read a reservation of the active workspace",
  description:
    "Returns a single reservation scoped to the x-workspace-id workspace. Requires floor:read; a reservation of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      reservationId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "The reservation",
      content: {
        "application/json": {
          schema: getReservationByIdResponseSchema,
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
      description: "No reservation with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateReservationRoute = createRoute({
  operationId: "updateReservation",
  method: "patch",
  path: "/workspace/floor/reservations/{reservationId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:reservation:update",
    }),
  ],
  tags: ["floor"],
  summary: "Update a reservation of the active workspace",
  description:
    "Updates a reservation's details and/or status. Status moves follow the lifecycle: pending -> confirmed (also cancelled / no_show), confirmed -> cancelled / no_show; seating happens only through the seat endpoint, and a terminal reservation accepts no further changes. A no-change request returns the current row without writing an audit row. A transition's audit row uses the verb itself and the matching floor.reservation.* event is emitted; detail-only edits record as updated. Requires floor:reservation:update.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      reservationId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateReservationSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Reservation updated (or unchanged)",
      content: {
        "application/json": {
          schema: updateReservationResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:reservation:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No reservation (or supplied table) with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "Illegal status transition or a terminal reservation receiving changes",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteReservationRoute = createRoute({
  operationId: "deleteReservation",
  method: "delete",
  path: "/workspace/floor/reservations/{reservationId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:reservation:delete",
    }),
  ],
  tags: ["floor"],
  summary: "Delete a reservation of the active workspace",
  description:
    "Hard-deletes the reservation (planning records are not financial history). Requires floor:reservation:delete; a reservation.deleted audit row and a floor.reservation.deleted event are written on the same transaction. A reservation of another workspace is indistinguishable from a missing one and reported as not found.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      reservationId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Reservation deleted; returns the removed row",
      content: {
        "application/json": {
          schema: updateReservationResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:reservation:delete",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No reservation with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const seatReservationRoute = createRoute({
  operationId: "seatReservation",
  method: "post",
  path: "/workspace/floor/reservations/{reservationId}/seat",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "floor:reservation:update",
    }),
  ],
  tags: ["floor"],
  summary: "Seat a reservation at a table",
  description:
    "Seats the reservation at the supplied table: the reservation moves to seated with the table assigned and the table's state machine runs its free -> seated edge on the same transaction. The table must be free, active, and unmerged. Table capacity (seat_count >= party_size) is enforced unless overrideCapacity is set with a mandatory reason. Requires floor:reservation:update.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      reservationId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: seatReservationSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Reservation seated; returns the updated reservation",
      content: {
        "application/json": {
          schema: updateReservationResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant floor:reservation:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "No reservation (or table) with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "The reservation is terminal, the table is not free/merged, capacity is short without an override, or the override lacks a reason",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

floorReservationsRoutes.openapi(getReservationsRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new ReservationsService(db).getReservations({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

floorReservationsRoutes.openapi(createReservationRoute, async (c) => {
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ReservationsService(db).createReservation({
    ...body,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.reservation) {
    throw new NotFoundError("workspace or table not found");
  }

  return c.json(result, StatusCodes.CREATED);
});

floorReservationsRoutes.openapi(getReservationRoute, async (c) => {
  const { reservationId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new ReservationsService(db).getReservationById({
    id: reservationId,
    workspaceId,
  });

  if (!result.reservation) {
    throw new NotFoundError("reservation not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorReservationsRoutes.openapi(updateReservationRoute, async (c) => {
  const { reservationId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ReservationsService(db).updateReservation({
    ...body,
    id: reservationId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.reservation) {
    throw new NotFoundError("reservation or table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorReservationsRoutes.openapi(deleteReservationRoute, async (c) => {
  const { reservationId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ReservationsService(db).deleteReservation({
    id: reservationId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.reservation) {
    throw new NotFoundError("reservation not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

floorReservationsRoutes.openapi(seatReservationRoute, async (c) => {
  const { reservationId } = c.req.valid("param");
  const body = c.req.valid("json");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new ReservationsService(db).seatReservation({
    ...body,
    id: reservationId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.reservation) {
    throw new NotFoundError("reservation or table not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

export { floorReservationsRoutes };
