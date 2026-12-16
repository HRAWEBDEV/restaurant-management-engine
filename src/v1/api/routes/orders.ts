import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";

/**
 * The status codes the idempotency helper may produce. `http-status-codes`
 * v2 exposes no reusable type for the JSON-writable subset.
 */
type JsonStatus = 200 | 201 | 400 | 401 | 403 | 404 | 409;

import { db } from "../../../db/connect";
import {
  cancelOrderResponseSchema,
  createOrderResponseSchema,
  createOrderSchema,
  getOrderByIdResponseSchema,
  getOrdersResponseSchema,
  placeOrderResponseSchema,
  updateOrderInfoResponseSchema,
  updateOrderInfoSchema,
  OrdersService,
} from "../../../services/ordersService";
import {
  addLineItemsResponseSchema,
  addLineItemsSchema,
  editLineItemResponseSchema,
  editLineItemSchema,
  removeLineItemResponseSchema,
  voidLineItemResponseSchema,
  voidLineItemSchema,
  OrderLineItemsService,
} from "../../../services/orderLineItemsService";
import {
  createCourseResponseSchema,
  createCourseSchema,
  fireCourseResponseSchema,
  CoursesService,
} from "../../../services/coursesService";
import {
  createCheckResponseSchema,
  createCheckSchema,
  mergeCheckResponseSchema,
  mergeCheckSchema,
  splitCheckResponseSchema,
  splitCheckSchema,
  transferLineItemResponseSchema,
  transferLineItemSchema,
  ChecksService,
} from "../../../services/checksService";
import {
  addDiscountResponseSchema,
  addDiscountSchema,
  OrderDiscountsService,
} from "../../../services/orderDiscountsService";
import { IdempotencyKeysService } from "../../../services/idempotencyKeysService";
import {
  type AuthContext,
  getContextUser,
} from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import {
  createErrorResponse,
  errorResponseSchema,
} from "../../utils/apiErrorResponse";

/**
 * Order routes (Phase 4 — docs/plan/04-orders.md), mounted in the
 * workspace-scoped zone: both tenant headers are required and
 * requireLevelPermissions enforces the order grants at
 * organizationWorkspace level. Every mutating endpoint takes an optional
 * `Idempotency-Key` header (safe retries — replays return the stored
 * response; same key with a different body is a 409) and a body `version`
 * for optimistic concurrency (mismatch is a 409). Money is never
 * client-sent: prices resolve server-side from the catalog and totals
 * recompute on every mutation.
 */
const ordersRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

/**
 * The shared error responses for a mutating route: invalid input,
 * not signed in, tenant/permission failure, missing rows, and the conflict
 * family (state machine, version mismatch, idempotency reuse).
 */
function mutationErrors(extra409?: string) {
  return {
    400: {
      description: "Invalid input",
      content: { "application/json": { schema: errorResponseSchema } },
    },
    401: {
      description: "Not signed in",
      content: { "application/json": { schema: errorResponseSchema } },
    },
    403: {
      description:
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant the route's order permission",
      content: { "application/json": { schema: errorResponseSchema } },
    },
    404: {
      description: "No such order (or referenced row) in the x-workspace-id workspace",
      content: { "application/json": { schema: errorResponseSchema } },
    },
    409: {
      description:
        extra409 ??
        "State conflict (illegal transition, version mismatch, or idempotency key reuse)",
      content: { "application/json": { schema: errorResponseSchema } },
    },
  };
}

function readErrors() {
  return {
    401: {
      description: "Not signed in",
      content: { "application/json": { schema: errorResponseSchema } },
    },
    403: {
      description:
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant order:read",
      content: { "application/json": { schema: errorResponseSchema } },
    },
  };
}

/**
 * The safe-retry wrapper shared by every mutating order endpoint. With a
 * key: the first caller claims the key, executes, and stores its response;
 * a retry with the same key and body replays the stored response; the same
 * key with a different body is a 409; a claim still in flight gets a
 * short bounded wait, then a 409 (the client retries with the same key
 * and replays). Errors release the claim so a retry can re-execute.
 *
 * `requestSource` is the handler's validated input (the raw body stream is
 * already consumed by the route validator by handler time) — the request
 * fingerprint is method + path + validated input.
 *
 * Typed `Promise<never>` because the handler never returns a value past
 * this call — the helper produces the final JSON response itself.
 */
async function withIdempotency(
  c: Parameters<typeof requireWorkspaceContext>[0],
  requestSource: unknown,
  run: () => Promise<{ status: JsonStatus; body: unknown }>,
): Promise<never> {
  const { workspaceId } = requireWorkspaceContext(c);
  const key = c.req.header(IDEMPOTENCY_KEY_HEADER);

  if (!key) {
    const { status, body } = await run();
    return c.json(body, status) as never;
  }

  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${c.req.method} ${c.req.path} `);
  hasher.update(JSON.stringify(requestSource));
  const requestHash = hasher.digest("hex");

  const idempotency = new IdempotencyKeysService(db);

  let claim = await idempotency.claim({
    workspaceId,
    key,
    requestHash,
  });

  if (claim.kind === "in_progress") {
    // The first caller is still committing; wait briefly for its stored
    // response before reporting the collision.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      claim = await idempotency.claim({
        workspaceId,
        key,
        requestHash,
      });

      if (claim.kind !== "in_progress") {
        break;
      }
    }
  }

  if (claim.kind === "replay") {
    return c.json(
      claim.responseBody,
      claim.responseStatus as JsonStatus,
    ) as never;
  }

  if (claim.kind === "mismatch") {
    return c.json(
      createErrorResponse({
        message:
          "this idempotency key was already used for a different request",
        code: "IDEMPOTENCY_KEY_REUSED",
      }),
      StatusCodes.CONFLICT,
    ) as never;
  }

  try {
    const { status, body } = await run();
    await idempotency.store({
      workspaceId,
      key,
      requestHash,
      responseStatus: status,
      responseBody: body,
    });
    return c.json(body, status) as never;
  } catch (error) {
    // The mutation never committed; release the claim so the retry can
    // re-execute.
    await idempotency.forget({ workspaceId, key }).catch(() => undefined);
    throw error;
  }
}

const orderIdParam = z.object({ orderId: z.uuid() });
const lineItemIdParam = z.object({
  orderId: z.uuid(),
  lineItemId: z.uuid(),
});
const courseIdParam = z.object({
  orderId: z.uuid(),
  courseId: z.uuid(),
});
const checkIdParam = z.object({
  orderId: z.uuid(),
  checkId: z.uuid(),
});

const tenantHeadersDescription =
  "Requires membership of the workspace's organization and an effective workspace role (both tenant headers).";

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const listOrdersRoute = createRoute({
  operationId: "listOrders",
  method: "get",
  path: "/workspace/orders",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:read",
    }),
  ],
  tags: ["orders"],
  summary: "List the active workspace's orders",
  description: `Returns the workspace's orders, newest first, optionally filtered by status, type, and table. ${tenantHeadersDescription} Requires order:read.`,
  request: {
    headers: tenantHeadersSchema,
    query: z.object({
      status: z
        .enum(["draft", "open", "in_progress", "completed", "cancelled"])
        .optional(),
      type: z.enum(["dine_in", "takeaway", "delivery"]).optional(),
      tableId: z.uuid().optional(),
    }),
  },
  responses: {
    200: {
      description: "The workspace's orders",
      content: { "application/json": { schema: getOrdersResponseSchema } },
    },
    ...readErrors(),
  },
});

ordersRoutes.openapi(listOrdersRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const filters = c.req.valid("query");
  const result = await new OrdersService(db).getOrders({
    filters: {
      workspaceId,
      status: filters.status,
      type: filters.type,
      tableId: filters.tableId,
    },
  });

  return c.json(result, StatusCodes.OK);
});

const getOrderRoute = createRoute({
  operationId: "getOrder",
  method: "get",
  path: "/workspace/orders/{orderId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:read",
    }),
  ],
  tags: ["orders"],
  summary: "Read an order's full aggregate",
  description: `Returns the order with its line items (including the frozen modifier snapshots), courses, checks (with their line assignments), and discounts. ${tenantHeadersDescription} Requires order:read.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
  },
  responses: {
    200: {
      description: "The order aggregate",
      content: { "application/json": { schema: getOrderByIdResponseSchema } },
    },
    ...readErrors(),
    404: {
      description: "No order with that id in the x-workspace-id workspace",
      content: { "application/json": { schema: errorResponseSchema } },
    },
  },
});

ordersRoutes.openapi(getOrderRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const { orderId } = c.req.valid("param");
  const result = await new OrdersService(db).getOrderById({
    id: orderId,
    workspaceId,
  });

  if (!result.order) {
    throw new NotFoundError("order not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

const createOrderRoute = createRoute({
  operationId: "createOrder",
  method: "post",
  path: "/workspace/orders",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:create",
    }),
  ],
  tags: ["orders"],
  summary: "Create a draft order",
  description: `Creates a draft order: server-allocated per-workspace order number, a public status token, the default "Check 1", and zero totals. The table, when supplied, must belong to the workspace (seating is validated at place time). Idempotency-Key supported; no version needed (new rows start at version 1). Requires order:create.`,
  request: {
    headers: tenantHeadersSchema,
    body: { required: true, content: { "application/json": { schema: createOrderSchema } } },
  },
  responses: {
    201: {
      description: "Order created (draft)",
      content: { "application/json": { schema: createOrderResponseSchema } },
    },
    ...mutationErrors(
      "State conflict (merged table attachment or idempotency key reuse)",
    ),
  },
});

ordersRoutes.openapi(createOrderRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const input = c.req.valid("json");
    const { order } = await new OrdersService(db).createOrder({
      ...input,
      workspaceId,
      userId: user.id,
    });

    if (!order) {
      throw new NotFoundError("workspace or table not found");
    }

    return { status: StatusCodes.CREATED, body: { order } };
  }),
);

const placeOrderRoute = createRoute({
  operationId: "placeOrder",
  method: "post",
  path: "/workspace/orders/{orderId}/place",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:edit",
    }),
  ],
  tags: ["orders"],
  summary: "Place a draft order (draft -> open)",
  description: `Places the order. Dine-in orders require their table to be seated (or already ordered) — a free table must be seated first; placing on a seated table drives the floor's seated -> ordered edge on the same transaction. Emits order.placed. Requires order:edit; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
    body: { required: true, content: { "application/json": { schema: z.object({ version: z.number().int().min(1) }) } } },
  },
  responses: {
    200: {
      description: "Order placed",
      content: { "application/json": { schema: placeOrderResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(placeOrderRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId } = c.req.valid("param");
    const { version } = c.req.valid("json");
    const { order } = await new OrdersService(db).placeOrder({
      id: orderId,
      workspaceId,
      userId: user.id,
      version,
    });

    if (!order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: { order } };
  }),
);

const cancelOrderRoute = createRoute({
  operationId: "cancelOrder",
  method: "post",
  path: "/workspace/orders/{orderId}/cancel",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:cancel",
    }),
  ],
  tags: ["orders"],
  summary: "Cancel an order (no fired items allowed)",
  description: `Cancels the order from draft/open/in_progress. Refused while any item has fired — void the fired items first (the kitchen story stays consistent). Emits order.cancelled. Requires order:cancel; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
    body: { required: true, content: { "application/json": { schema: z.object({ version: z.number().int().min(1) }) } } },
  },
  responses: {
    200: {
      description: "Order cancelled",
      content: { "application/json": { schema: cancelOrderResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(cancelOrderRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId } = c.req.valid("param");
    const { version } = c.req.valid("json");
    const { order } = await new OrdersService(db).cancelOrder({
      id: orderId,
      workspaceId,
      userId: user.id,
      version,
    });

    if (!order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: { order } };
  }),
);

const customerRoute = createRoute({
  operationId: "updateOrderCustomer",
  method: "post",
  path: "/workspace/orders/{orderId}/customer",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:edit",
    }),
  ],
  tags: ["orders"],
  summary: "Attach customer contact info",
  description: `Sets the order's customer name and/or phone (takeaway/delivery contact, scope 43). A no-change request returns the current row. Requires order:edit; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
    body: { required: true, content: { "application/json": { schema: updateOrderInfoSchema.pick({ version: true, customerName: true, customerPhone: true }) } } },
  },
  responses: {
    200: {
      description: "Customer info attached (or unchanged)",
      content: { "application/json": { schema: updateOrderInfoResponseSchema } },
    },
    ...mutationErrors(),
  },
});

const notesRoute = createRoute({
  operationId: "updateOrderNotes",
  method: "post",
  path: "/workspace/orders/{orderId}/notes",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:edit",
    }),
  ],
  tags: ["orders"],
  summary: "Attach order notes",
  description: `Sets the order's notes ("gate code 4482", allergies). A no-change request returns the current row. Requires order:edit; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
    body: { required: true, content: { "application/json": { schema: updateOrderInfoSchema.pick({ version: true, notes: true }) } } },
  },
  responses: {
    200: {
      description: "Notes attached (or unchanged)",
      content: { "application/json": { schema: updateOrderInfoResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(customerRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId } = c.req.valid("param");
    const input = c.req.valid("json");
    const { order } = await new OrdersService(db).updateOrderInfo({
      id: orderId,
      workspaceId,
      userId: user.id,
      version: input.version,
      customerName: input.customerName,
      customerPhone: input.customerPhone,
    });

    if (!order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: { order } };
  }),
);

ordersRoutes.openapi(notesRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId } = c.req.valid("param");
    const input = c.req.valid("json");
    const { order } = await new OrdersService(db).updateOrderInfo({
      id: orderId,
      workspaceId,
      userId: user.id,
      version: input.version,
      notes: input.notes,
    });

    if (!order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: { order } };
  }),
);

// ---------------------------------------------------------------------------
// Line items
// ---------------------------------------------------------------------------

const addItemsRoute = createRoute({
  operationId: "addItems",
  method: "post",
  path: "/workspace/orders/{orderId}/items",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:item:add",
    }),
  ],
  tags: ["orders"],
  summary: "Add line items to an order",
  description: `Adds line items (menu item, optional variant, modifier selections, quantity, seat, note, optional course). Prices resolve server-side from the catalog and are snapshotted with names and the tax rate; the client never sends money. Every item must be active, in-window, and not sold out; every modifier must belong to a group attached to the item; items land on the order's first open check. Requires order:item:add; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
    body: { required: true, content: { "application/json": { schema: addLineItemsSchema } } },
  },
  responses: {
    200: {
      description: "Line items added",
      content: { "application/json": { schema: addLineItemsResponseSchema } },
    },
    ...mutationErrors(
      "Validation conflict (unknown/inactive/sold-out item, foreign variant or modifier, full check set, version mismatch, idempotency key reuse)",
    ),
  },
});

ordersRoutes.openapi(addItemsRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new OrderLineItemsService(db).addLineItems({
      orderId,
      workspaceId,
      userId: user.id,
      version: input.version,
      items: input.items,
    });

    if (!result.order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

const editItemRoute = createRoute({
  operationId: "editItem",
  method: "patch",
  path: "/workspace/orders/{orderId}/items/{lineItemId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:edit",
    }),
  ],
  tags: ["orders"],
  summary: "Edit a pre-fire line item",
  description: `Edits a line item's quantity, seat number, and/or note before it fires. A fired line is frozen — corrections go through void/comp. Requires order:edit; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: lineItemIdParam,
    body: { required: true, content: { "application/json": { schema: editLineItemSchema } } },
  },
  responses: {
    200: {
      description: "Line item edited",
      content: { "application/json": { schema: editLineItemResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(editItemRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId, lineItemId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new OrderLineItemsService(db).editLineItem({
      orderId,
      lineItemId,
      workspaceId,
      userId: user.id,
      quantity: input.quantity,
      seatNumber: input.seatNumber,
      note: input.note,
      version: input.version,
    });

    if (!result.order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

const removeItemRoute = createRoute({
  operationId: "removeItem",
  method: "delete",
  path: "/workspace/orders/{orderId}/items/{lineItemId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:edit",
    }),
  ],
  tags: ["orders"],
  summary: "Remove a pre-fire line item",
  description: `Removes a line item that has not fired (hard delete — there is nothing to keep). A fired item is voided instead, never deleted. Requires order:edit; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: lineItemIdParam,
    body: { required: true, content: { "application/json": { schema: z.object({ version: z.number().int().min(1) }) } } },
  },
  responses: {
    200: {
      description: "Line item removed; returns the refreshed order",
      content: { "application/json": { schema: removeLineItemResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(removeItemRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId, lineItemId } = c.req.valid("param");
    const { version } = c.req.valid("json");
    const result = await new OrderLineItemsService(db).removeLineItem({
      orderId,
      lineItemId,
      workspaceId,
      userId: user.id,
      version,
    });

    if (!result.order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

const voidItemRoute = createRoute({
  operationId: "voidItem",
  method: "post",
  path: "/workspace/orders/{orderId}/items/{lineItemId}/void",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:item:void",
    }),
  ],
  tags: ["orders"],
  summary: "Void a line item (reason mandatory)",
  description: `Voids a placed or fired line item with a mandatory reason: the row stays, the status flips to voided, the actor is recorded, and the totals drop the line. Requires order:item:void; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: lineItemIdParam,
    body: { required: true, content: { "application/json": { schema: voidLineItemSchema } } },
  },
  responses: {
    200: {
      description: "Line item voided",
      content: { "application/json": { schema: voidLineItemResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(voidItemRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId, lineItemId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new OrderLineItemsService(db).voidLineItem({
      orderId,
      lineItemId,
      workspaceId,
      userId: user.id,
      version: input.version,
      reason: input.reason,
    });

    if (!result.order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

const compItemRoute = createRoute({
  operationId: "compItem",
  method: "post",
  path: "/workspace/orders/{orderId}/items/{lineItemId}/comp",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:item:comp",
    }),
  ],
  tags: ["orders"],
  summary: "Comp a line item (manager approval)",
  description: `Comps a placed or fired line item with a mandatory reason: the kitchen made it, the guest does not pay. The actor is recorded on the row and in the audit trail. Requires order:item:comp — a workspace admin grant, or the organization-level grant (org owner/admin); version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: lineItemIdParam,
    body: { required: true, content: { "application/json": { schema: voidLineItemSchema } } },
  },
  responses: {
    200: {
      description: "Line item comped",
      content: { "application/json": { schema: voidLineItemResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(compItemRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId, lineItemId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new OrderLineItemsService(db).compLineItem({
      orderId,
      lineItemId,
      workspaceId,
      userId: user.id,
      version: input.version,
      reason: input.reason,
    });

    if (!result.order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

// ---------------------------------------------------------------------------
// Courses
// ---------------------------------------------------------------------------

const createCourseRoute = createRoute({
  operationId: "createCourse",
  method: "post",
  path: "/workspace/orders/{orderId}/courses",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:edit",
    }),
  ],
  tags: ["orders"],
  summary: "Create a course (firing round)",
  description: `Creates an unfired course on the order (position is the per-order sequence). Firing happens separately. Requires order:edit; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
    body: { required: true, content: { "application/json": { schema: createCourseSchema } } },
  },
  responses: {
    200: {
      description: "Course created",
      content: { "application/json": { schema: createCourseResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(createCourseRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new CoursesService(db).createCourse({
      orderId,
      workspaceId,
      userId: user.id,
      version: input.version,
      name: input.name,
    });

    if (!result.order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

const fireCourseRoute = createRoute({
  operationId: "fireCourse",
  method: "post",
  path: "/workspace/orders/{orderId}/courses/{courseId}/fire",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:edit",
    }),
  ],
  tags: ["orders"],
  summary: "Fire a course to the kitchen",
  description: `Fires the course: its placed lines (plus the order's courseless "fire with the next course" lines) stamp to fired, the order flips to in_progress on the first fire, and order.course.fired emits — the event kitchen tickets (Phase 5) and inventory depletion consume. Requires order:edit; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: courseIdParam,
    body: { required: true, content: { "application/json": { schema: z.object({ version: z.number().int().min(1) }) } } },
  },
  responses: {
    200: {
      description: "Course fired",
      content: { "application/json": { schema: fireCourseResponseSchema } },
    },
    ...mutationErrors(
      "State conflict (draft order, already-fired course, nothing to fire, version mismatch, idempotency key reuse)",
    ),
  },
});

ordersRoutes.openapi(fireCourseRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId, courseId } = c.req.valid("param");
    const { version } = c.req.valid("json");
    const result = await new CoursesService(db).fireCourse({
      orderId,
      courseId,
      workspaceId,
      userId: user.id,
      version,
    });

    if (!result.order) {
      throw new NotFoundError("order or course not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

// ---------------------------------------------------------------------------
// Discounts
// ---------------------------------------------------------------------------

const addDiscountRoute = createRoute({
  operationId: "addDiscount",
  method: "post",
  path: "/workspace/orders/{orderId}/discounts",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:discount:apply",
    }),
  ],
  tags: ["orders"],
  summary: "Apply a discount (order- or check-level)",
  description: `Applies a discount to the whole order (no checkId) or to one of its open checks. percent values are basis points (1000 = 10%), amount values are minor units; the reason is mandatory and the session user records as the approver. Discounts are capped at the scope's payable subtotal. Requires order:discount:apply; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
    body: { required: true, content: { "application/json": { schema: addDiscountSchema } } },
  },
  responses: {
    200: {
      description: "Discount applied",
      content: { "application/json": { schema: addDiscountResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(addDiscountRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new OrderDiscountsService(db).addDiscount({
      orderId,
      workspaceId,
      userId: user.id,
      version: input.version,
      checkId: input.checkId,
      type: input.type,
      value: input.value,
      reason: input.reason,
    });

    if (!result.order) {
      throw new NotFoundError("order or check not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const createCheckRoute = createRoute({
  operationId: "createCheck",
  method: "post",
  path: "/workspace/orders/{orderId}/checks",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:check:create",
    }),
  ],
  tags: ["orders"],
  summary: "Create an additional check",
  description: `Creates an additional open check on the order (name defaults to "Check N"). Requires order:check:create; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: orderIdParam,
    body: { required: true, content: { "application/json": { schema: createCheckSchema } } },
  },
  responses: {
    200: {
      description: "Check created",
      content: { "application/json": { schema: createCheckResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(createCheckRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new ChecksService(db).createCheck({
      orderId,
      workspaceId,
      userId: user.id,
      version: input.version,
      name: input.name,
    });

    if (!result.order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

const splitCheckRoute = createRoute({
  operationId: "splitCheck",
  method: "post",
  path: "/workspace/orders/{orderId}/checks/{checkId}/split",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:check:update",
    }),
  ],
  tags: ["orders"],
  summary: "Split lines off a check onto a new one",
  description: `Moves the named line items (currently on the source check) onto a new open check. The source check must be open and is left open even when emptied. Requires order:check:update; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: checkIdParam,
    body: { required: true, content: { "application/json": { schema: splitCheckSchema } } },
  },
  responses: {
    200: {
      description: "Check split; returns the new check",
      content: { "application/json": { schema: splitCheckResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(splitCheckRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId, checkId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new ChecksService(db).splitCheck({
      orderId,
      checkId,
      workspaceId,
      userId: user.id,
      version: input.version,
      lineItemIds: input.lineItemIds,
      name: input.name,
    });

    if (!result.order) {
      throw new NotFoundError("order or check not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

const mergeCheckRoute = createRoute({
  operationId: "mergeCheck",
  method: "post",
  path: "/workspace/orders/{orderId}/checks/{checkId}/merge",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:check:update",
    }),
  ],
  tags: ["orders"],
  summary: "Merge another open check into this one",
  description: `Folds the other open check into this one: its line items move over and the folded check voids (empty, settled by folding). Requires order:check:update; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: checkIdParam,
    body: { required: true, content: { "application/json": { schema: mergeCheckSchema } } },
  },
  responses: {
    200: {
      description: "Checks merged; returns the surviving check",
      content: { "application/json": { schema: mergeCheckResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(mergeCheckRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId, checkId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new ChecksService(db).mergeCheck({
      orderId,
      checkId,
      workspaceId,
      userId: user.id,
      version: input.version,
      otherCheckId: input.otherCheckId,
    });

    if (!result.order) {
      throw new NotFoundError("order or check not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

const transferItemRoute = createRoute({
  operationId: "transferItem",
  method: "post",
  path: "/workspace/orders/{orderId}/items/{lineItemId}/transfer",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "order:check:update",
    }),
  ],
  tags: ["orders"],
  summary: "Transfer a line item to another order",
  description: `Moves a payable line item to another order of the workspace (its course assignment drops; its check assignment moves to the target's first open check). Both orders recompute totals and bump versions. Requires order:check:update; version mismatch is a 409.`,
  request: {
    headers: tenantHeadersSchema,
    params: lineItemIdParam,
    body: { required: true, content: { "application/json": { schema: transferLineItemSchema } } },
  },
  responses: {
    200: {
      description: "Item transferred; returns both orders",
      content: { "application/json": { schema: transferLineItemResponseSchema } },
    },
    ...mutationErrors(),
  },
});

ordersRoutes.openapi(transferItemRoute, (c) =>
  withIdempotency(c, c.req.valid("json"), async () => {
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);
    const { orderId, lineItemId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await new ChecksService(db).transferLineItem({
      orderId,
      lineItemId,
      workspaceId,
      userId: user.id,
      version: input.version,
      targetOrderId: input.targetOrderId,
    });

    if (!result.order) {
      throw new NotFoundError("order not found in this workspace");
    }

    return { status: StatusCodes.OK, body: result };
  }),
);

export { ordersRoutes };
