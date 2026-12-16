import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { StatusCodes } from "http-status-codes";
import { db } from "../../../db/connect";
import {
  createWebhookSubscriptionResponseSchema,
  createWebhookSubscriptionSchema,
  getWebhookDeliveriesResponseSchema,
  getWebhookSubscriptionsResponseSchema,
  redeliverWebhookDeliveryResponseSchema,
  updateWebhookSubscriptionSchema,
  webhookSubscriptionResponseSchema,
  WebhooksService,
} from "../../../services/webhooksService";
import { type AuthContext, getContextUser } from "../../../utils/AuthContext";
import { NotFoundError } from "../../../utils/NotFoundError";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * Webhook subscription management, workspace-scoped: both tenant headers are
 * required — organizationMemberMiddleware resolves the organization
 * membership and workspaceRoleMiddleware the effective workspace role before
 * the handler runs — and the workspace is addressed only through the
 * x-workspace-id header. Every route requires webhook:manage, which only
 * the workspace admin role (and the organization owner's implicit admin)
 * holds.
 *
 * The signing secret is generated server-side, stored encrypted (AES-256-GCM),
 * and returned exactly once, on create. Deliveries are table-driven: listing
 * shows each attempt state; redeliver resets a dead-lettered (or delivered)
 * row for another round and immediately triggers the worker.
 */
const webhooksRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const webhookIdParamSchema = z.object({
  id: z.uuid().openapi({ description: "Webhook subscription id" }),
});

const getWebhookDeliveriesQuerySchema = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const redeliverDeliveryParamSchema = webhookIdParamSchema.extend({
  deliveryId: z.uuid().openapi({ description: "Webhook delivery id" }),
});

const listWebhooksRoute = createRoute({
  operationId: "listWebhooks",
  method: "get",
  path: "/workspace/webhooks",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "webhook:manage",
    }),
  ],
  tags: ["webhooks"],
  summary: "List the active workspace's webhook subscriptions",
  description:
    "Returns the workspace's webhook subscriptions (url, event type filter, active flag). Secrets are never included — the plaintext is shown once, on create. Requires webhook:manage.",
  request: {
    headers: tenantHeadersSchema,
  },
  responses: {
    200: {
      description: "The workspace's subscriptions, oldest created first",
      content: {
        "application/json": {
          schema: getWebhookSubscriptionsResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant webhook:manage",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const createWebhookRoute = createRoute({
  operationId: "createWebhook",
  method: "post",
  path: "/workspace/webhooks",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "webhook:manage",
    }),
  ],
  tags: ["webhooks"],
  summary: "Create a webhook subscription in the active workspace",
  description:
    "Registers an http(s) target the delivery worker POSTs event envelopes to, signed with X-RM-Signature (t=<unix>,v1=<hmac-sha256> over timestamp.body). eventTypes filters what is delivered (empty = all events; validated against the event registry). The server generates the signing secret, stores only its ciphertext, and returns the plaintext exactly once — store it now. Only events committed after creation are delivered. Requires webhook:manage.",
  request: {
    headers: tenantHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createWebhookSubscriptionSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description:
        "Subscription created; the secret is the only response that ever carries it",
      content: {
        "application/json": {
          schema: createWebhookSubscriptionResponseSchema,
        },
      },
    },
    400: {
      description: "Invalid input (url scheme, unknown event types)",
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant webhook:manage",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const updateWebhookRoute = createRoute({
  operationId: "updateWebhook",
  method: "patch",
  path: "/workspace/webhooks/{id}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "webhook:manage",
    }),
  ],
  tags: ["webhooks"],
  summary: "Update a webhook subscription",
  description:
    "Updates the url, event type filter, and/or active flag of one of the workspace's subscriptions. A no-change request returns the current row. The secret cannot be changed here — rotation arrives with Phase 9. Requires webhook:manage.",
  request: {
    headers: tenantHeadersSchema,
    params: webhookIdParamSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: updateWebhookSubscriptionSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Subscription updated (or unchanged)",
      content: {
        "application/json": {
          schema: webhookSubscriptionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant webhook:manage",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "Unknown subscription id, or a subscription of another workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const deleteWebhookRoute = createRoute({
  operationId: "deleteWebhook",
  method: "delete",
  path: "/workspace/webhooks/{id}",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "webhook:manage",
    }),
  ],
  tags: ["webhooks"],
  summary: "Delete a webhook subscription",
  description:
    "Hard-deletes one of the workspace's subscriptions; its pending deliveries stop being created (existing rows cascade away with it). Requires webhook:manage.",
  request: {
    headers: tenantHeadersSchema,
    params: webhookIdParamSchema,
  },
  responses: {
    200: {
      description: "Subscription deleted",
      content: {
        "application/json": {
          schema: webhookSubscriptionResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant webhook:manage",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "Unknown subscription id, or a subscription of another workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const listWebhookDeliveriesRoute = createRoute({
  operationId: "listWebhookDeliveries",
  method: "get",
  path: "/workspace/webhooks/{id}/deliveries",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "webhook:manage",
    }),
  ],
  tags: ["webhooks"],
  summary: "List a webhook subscription's deliveries",
  description:
    "Returns the subscription's delivery rows, newest event first, with each row's status (pending / delivered / dead_letter), attempt count, next attempt time, and last response code. Paginated with the before cursor (the last-seen event seq from the previous page). Requires webhook:manage.",
  request: {
    headers: tenantHeadersSchema,
    params: webhookIdParamSchema,
    query: getWebhookDeliveriesQuerySchema,
  },
  responses: {
    200: {
      description: "The subscription's delivery rows, newest event first",
      content: {
        "application/json": {
          schema: getWebhookDeliveriesResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant webhook:manage",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description: "Unknown subscription id, or a subscription of another workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

const redeliverWebhookDeliveryRoute = createRoute({
  operationId: "redeliverWebhookDelivery",
  method: "post",
  path: "/workspace/webhooks/{id}/deliveries/{deliveryId}/redeliver",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "webhook:manage",
    }),
  ],
  tags: ["webhooks"],
  summary: "Redeliver a webhook delivery",
  description:
    "Resets one delivery for another round of attempts: status pending, attempts cleared, due immediately, so the next worker poll (within seconds) fires it. Already-pending deliveries are returned untouched — redelivery is idempotent on (subscription, event seq). Requires webhook:manage.",
  request: {
    headers: tenantHeadersSchema,
    params: redeliverDeliveryParamSchema,
  },
  responses: {
    200: {
      description: "The reset delivery row",
      content: {
        "application/json": {
          schema: redeliverWebhookDeliveryResponseSchema,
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant webhook:manage",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    404: {
      description:
        "Unknown subscription or delivery id, or ids belonging to another workspace",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

webhooksRoutes.openapi(listWebhooksRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);

  const result = await new WebhooksService(db).getWebhookSubscriptions({
    workspaceId,
  });

  return c.json(result, StatusCodes.OK);
});

webhooksRoutes.openapi(createWebhookRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);
  const body = c.req.valid("json");

  const result = await new WebhooksService(db).createWebhookSubscription({
    workspaceId,
    userId: user.id,
    url: body.url,
    eventTypes: body.eventTypes,
    isActive: body.isActive,
  });

  return c.json(result, StatusCodes.CREATED);
});

webhooksRoutes.openapi(updateWebhookRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  const result = await new WebhooksService(db).updateWebhookSubscription({
    id,
    workspaceId,
    userId: user.id,
    url: body.url,
    eventTypes: body.eventTypes,
    isActive: body.isActive,
  });

  if (!result.subscription) {
    throw new NotFoundError("webhook subscription not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

webhooksRoutes.openapi(deleteWebhookRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const user = getContextUser(c);
  const { id } = c.req.valid("param");

  const result = await new WebhooksService(db).deleteWebhookSubscription({
    id,
    workspaceId,
    userId: user.id,
  });

  if (!result.subscription) {
    throw new NotFoundError("webhook subscription not found in this workspace");
  }

  return c.json(result, StatusCodes.OK);
});

webhooksRoutes.openapi(listWebhookDeliveriesRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const { id } = c.req.valid("param");
  const { before, limit } = c.req.valid("query");

  const service = new WebhooksService(db);
  const { subscription } = await service.getWebhookSubscriptionById({
    id,
    workspaceId,
  });

  if (!subscription) {
    throw new NotFoundError("webhook subscription not found in this workspace");
  }

  const result = await service.getWebhookDeliveries({
    subscriptionId: id,
    workspaceId,
    before,
    limit,
  });

  return c.json(result, StatusCodes.OK);
});

webhooksRoutes.openapi(redeliverWebhookDeliveryRoute, async (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const { id, deliveryId } = c.req.valid("param");

  const result = await new WebhooksService(db).redeliverWebhookDelivery({
    subscriptionId: id,
    deliveryId,
    workspaceId,
  });

  if (!result.delivery) {
    throw new NotFoundError(
      "webhook delivery not found for this subscription",
    );
  }

  return c.json(result, StatusCodes.OK);
});

export { webhooksRoutes };
