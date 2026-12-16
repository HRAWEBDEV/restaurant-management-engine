import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createPurchaseOrderResponseSchema,
  createPurchaseOrderSchema,
  getPurchaseOrderByIdResponseSchema,
  getPurchaseOrdersResponseSchema,
  PurchaseOrdersService,
  receivePurchaseOrderResponseSchema,
  receivePurchaseOrderSchema,
  transitionResponseSchema,
} from "../../../services/purchaseOrdersService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { NotFoundError } from "../../../utils/NotFoundError";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Purchase order routes — the supplier-order lifecycle. Creation is
 * guarded by inventory:purchase:create, every transition (send / receive /
 * close / cancel) by inventory:purchase:update, at organizationWorkspace
 * level, mirroring the catalog mounts. Receiving writes ledger movements,
 * so it is the operationally sensitive one.
 */
const inventoryPurchaseOrdersRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const getPurchaseOrdersRoute = createRoute({
  operationId: "getPurchaseOrders",
  method: "get",
  path: "/workspace/inventory/purchase-orders",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "List the active workspace's purchase orders",
  description:
    "Returns the workspace's purchase orders, newest first, with their supplier names. Lines are not included — the by-id read carries them. Requires membership of the workspace's organization and inventory:read.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's purchase orders, newest first",
      content: {
        "application/json": {
          schema: getPurchaseOrdersResponseSchema,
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

const createPurchaseOrderRoute = createRoute({
  operationId: "createPurchaseOrder",
  method: "post",
  path: "/workspace/inventory/purchase-orders",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:purchase:create",
    }),
  ],
  tags: ["inventory"],
  summary: "Create a draft purchase order in the active workspace",
  description:
    "Creates a draft purchase order for a supplier of the workspace, with its lines (ingredient, ordered quantity in any unit the workspace can convert to the ingredient's base unit, and per-line-unit cost in integer minor units). The supplier and every ingredient must belong to the workspace; a unit pair without an explicit conversion is rejected as a conflict; an ingredient may appear on at most one line. Requires inventory:purchase:create; a purchase_order.created audit row and an inventory.purchase_order.created event are written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createPurchaseOrderSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Purchase order created (draft)",
      content: {
        "application/json": {
          schema: createPurchaseOrderResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:purchase:create",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "The workspace disappeared between the tenant check and the insert, or the supplier/an ingredient is unknown in this workspace",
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

const getPurchaseOrderRoute = createRoute({
  operationId: "getPurchaseOrder",
  method: "get",
  path: "/workspace/inventory/purchase-orders/{purchaseOrderId}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:read",
    }),
  ],
  tags: ["inventory"],
  summary: "Read a purchase order of the active workspace",
  description:
    "Returns the purchase order with its lines (ordered and received quantities per line). A purchase order of another workspace is indistinguishable from a missing one and reported as not found. Requires inventory:read.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      purchaseOrderId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "The purchase order with its lines",
      content: {
        "application/json": {
          schema: getPurchaseOrderByIdResponseSchema,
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
        "No purchase order with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const sendPurchaseOrderRoute = createRoute({
  operationId: "sendPurchaseOrder",
  method: "post",
  path: "/workspace/inventory/purchase-orders/{purchaseOrderId}/send",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:purchase:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Send a purchase order to its supplier",
  description:
    "Moves a draft purchase order to sent. A purchase_order.sent audit row and an inventory.purchase_order.sent event are written on the same transaction. Requires inventory:purchase:update; an order in any other status is rejected as a conflict (re-sending a sent order is a no-op returning the current row).",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      purchaseOrderId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Purchase order sent (or already sent)",
      content: {
        "application/json": {
          schema: transitionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:purchase:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No purchase order with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "The order is not in a status that can move to sent",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const receivePurchaseOrderRoute = createRoute({
  operationId: "receivePurchaseOrder",
  method: "post",
  path: "/workspace/inventory/purchase-orders/{purchaseOrderId}/receive",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:purchase:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Record goods received on a purchase order",
  description:
    "Records a delivery: each call carries the additional amount received now per line (in the line's ordered unit) and appends one receipt movement to the stock ledger per line, converted into the ingredient's base unit, with the per-line cost normalized to a per-base-unit integer (rounded half-up). Allowed while the order is sent or received (partial receives accumulate until closed); the first receive flips the status to received and stamps received_at. Over-receiving is allowed — the ledger is the truth. Requires inventory:purchase:update; a purchase_order.received audit row, one inventory.purchase_order.received event, and one inventory.movement.recorded event per line are written on the same transaction.",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      purchaseOrderId: z.uuid(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: receivePurchaseOrderSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Goods recorded; the order with its updated lines",
      content: {
        "application/json": {
          schema: receivePurchaseOrderResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:purchase:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No purchase order with that id in the x-workspace-id workspace, or a received line is not part of the order",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description:
        "The order is in a status that cannot receive goods (draft must be sent first)",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const closePurchaseOrderRoute = createRoute({
  operationId: "closePurchaseOrder",
  method: "post",
  path: "/workspace/inventory/purchase-orders/{purchaseOrderId}/close",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:purchase:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Close a purchase order",
  description:
    "Closes a received purchase order — the bookkeeping end state; further receives are refused after it. A purchase_order.closed audit row and an inventory.purchase_order.closed event are written on the same transaction. Requires inventory:purchase:update; an order in any other status is rejected as a conflict (closing a closed order is a no-op returning the current row).",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      purchaseOrderId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Purchase order closed (or already closed)",
      content: {
        "application/json": {
          schema: transitionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:purchase:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No purchase order with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "The order is not in a status that can move to closed",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const cancelPurchaseOrderRoute = createRoute({
  operationId: "cancelPurchaseOrder",
  method: "post",
  path: "/workspace/inventory/purchase-orders/{purchaseOrderId}/cancel",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "inventory:purchase:update",
    }),
  ],
  tags: ["inventory"],
  summary: "Cancel a purchase order",
  description:
    "Cancels a draft or sent purchase order — never one already receiving goods. A purchase_order.cancelled audit row and an inventory.purchase_order.cancelled event are written on the same transaction. Requires inventory:purchase:update; an order in any other status is rejected as a conflict (cancelling a cancelled order is a no-op returning the current row).",
  request: {
    headers: tenantHeadersSchema,
    params: z.object({
      purchaseOrderId: z.uuid(),
    }),
  },
  responses: {
    200: {
      description: "Purchase order cancelled (or already cancelled)",
      content: {
        "application/json": {
          schema: transitionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant inventory:purchase:update",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "No purchase order with that id in the x-workspace-id workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    409: {
      description: "The order is not in a status that can move to cancelled",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

inventoryPurchaseOrdersRoutes.openapi(getPurchaseOrdersRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new PurchaseOrdersService(db).getPurchaseOrders({
    filters: { workspaceId },
  });

  return c.json(result, StatusCodes.OK);
});

inventoryPurchaseOrdersRoutes.openapi(
  createPurchaseOrderRoute,
  async (c) => {
    const body = c.req.valid("json");
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);

    const result = await new PurchaseOrdersService(db).createPurchaseOrder({
      ...body,
      workspaceId,
      // Always from the session; never from the request body.
      userId: user.id,
    });

    if (!result.purchaseOrder) {
      throw new NotFoundError("workspace not found");
    }

    return c.json(result, StatusCodes.CREATED);
  },
);

inventoryPurchaseOrdersRoutes.openapi(getPurchaseOrderRoute, async (c) => {
  const { purchaseOrderId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new PurchaseOrdersService(db).getPurchaseOrderById({
    id: purchaseOrderId,
    workspaceId,
  });

  if (!result.purchaseOrder) {
    throw new NotFoundError("purchase order not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

inventoryPurchaseOrdersRoutes.openapi(sendPurchaseOrderRoute, async (c) => {
  const { purchaseOrderId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new PurchaseOrdersService(db).sendPurchaseOrder({
    id: purchaseOrderId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.purchaseOrder) {
    throw new NotFoundError("purchase order not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

inventoryPurchaseOrdersRoutes.openapi(
  receivePurchaseOrderRoute,
  async (c) => {
    const { purchaseOrderId } = c.req.valid("param");
    const body = c.req.valid("json");
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);

    const result = await new PurchaseOrdersService(db).receivePurchaseOrder({
      ...body,
      id: purchaseOrderId,
      workspaceId,
      // Always from the session; never from the request body.
      userId: user.id,
    });

    if (!result.purchaseOrder) {
      throw new NotFoundError("purchase order not found in this workspace");
    }

    return c.json(result, StatusCodes.OK);
  },
);

inventoryPurchaseOrdersRoutes.openapi(closePurchaseOrderRoute, async (c) => {
  const { purchaseOrderId } = c.req.valid("param");
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);

  const result = await new PurchaseOrdersService(db).closePurchaseOrder({
    id: purchaseOrderId,
    workspaceId,
    // Always from the session; never from the request body.
    userId: user.id,
  });

  if (!result.purchaseOrder) {
    throw new NotFoundError("purchase order not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

inventoryPurchaseOrdersRoutes.openapi(
  cancelPurchaseOrderRoute,
  async (c) => {
    const { purchaseOrderId } = c.req.valid("param");
    const { workspaceId } = requireWorkspaceContext(c);
    const user = getContextUser(c);

    const result = await new PurchaseOrdersService(db).cancelPurchaseOrder({
      id: purchaseOrderId,
      workspaceId,
      // Always from the session; never from the request body.
      userId: user.id,
    });

    if (!result.purchaseOrder) {
      throw new NotFoundError("purchase order not found in this workspace");
    }

    return c.json(result, StatusCodes.OK);
  },
);

export { inventoryPurchaseOrdersRoutes };
