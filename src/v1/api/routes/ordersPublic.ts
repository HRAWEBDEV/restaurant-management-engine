import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "../../../db/connect";
import { orders } from "../../../db/schemas/orders";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * The guest-facing takeaway status read (scope 44): a public, read-only
 * status page addressed by the order's secret token — no session, no
 * tenant headers. Mounted in the public zone (before authMiddleware); the
 * uuid token is the credential, and the response exposes nothing but the
 * status a guest needs.
 */
const ordersPublicRoutes = new OpenAPIHono();

const publicOrderSchema = z.object({
  order: z
    .object({
      orderNumber: z.number().int(),
      status: z.string(),
      type: z.string(),
      customerName: z.string().nullable(),
    })
    .nullable(),
});

const getOrderStatusRoute = createRoute({
  operationId: "getOrderStatus",
  method: "get",
  path: "/workspace/orders/public/{token}",
  tags: ["orders"],
  summary: "Public order status by token",
  description:
    "Read-only status page for guests: returns the order number, lifecycle status, type, and customer name of the order holding this public token. No authentication — the uuid token is the credential; a wrong or missing token is indistinguishable from no order.",
  request: {
    params: z.object({
      token: z.uuid(),
    }),
  },
  responses: {
    200: {
      description:
        "The order's public status; order is null when no order carries that token",
      content: {
        "application/json": {
          schema: publicOrderSchema,
        },
      },
    },
  },
});

ordersPublicRoutes.openapi(getOrderStatusRoute, async (c) => {
  const { token } = c.req.valid("param");

  const [order] = await db
    .select({
      orderNumber: orders.orderNumber,
      status: orders.status,
      type: orders.type,
      customerName: orders.customerName,
    })
    .from(orders)
    .where(and(eq(orders.publicToken, token), isNotNull(orders.publicToken)))
    .limit(1);

  if (!order) {
    return c.json({ order: null }, StatusCodes.OK);
  }

  return c.json({ order }, StatusCodes.OK);
});

export { ordersPublicRoutes };
