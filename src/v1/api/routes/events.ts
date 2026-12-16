import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { streamSSE } from "hono/streaming";
import { db } from "../../../db/connect";
import {
  DomainEventsService,
  maxStreamBacklogLimit,
} from "../../../services/domainEventsService";
import { type AuthContext } from "../../../utils/AuthContext";
import { requireLevelPermissions } from "../../../middlewares/requireLevelPermissions";
import { tenantHeadersSchema } from "../../../utils/tenantContext";
import {
  registerSseClient,
  toSseMessage,
  type SseMessage,
} from "../../../events/sseRegistry";
import { requireWorkspaceContext } from "../../../utils/workspaceContext";
import { errorResponseSchema } from "../../utils/apiErrorResponse";

/**
 * SSE event stream, workspace-scoped: both tenant headers are required —
 * organizationMemberMiddleware resolves the organization membership and
 * workspaceRoleMiddleware the effective workspace role before the handler
 * runs — and the workspace is addressed only through the x-workspace-id
 * header. requireLevelPermissions enforces event:read, granted to every
 * workspace role: the stream is the live counterpart of the activity feed.
 *
 * Native browser EventSource cannot set headers, so consumers drive this
 * endpoint with a fetch-based SSE client (or an EventSource polyfill that
 * supports custom headers) to send the session cookie and tenant headers.
 *
 * Reconnect contract: every message's `id` is the event's seq; on reconnect
 * pass the last received seq as `since` (or rely on EventSource's automatic
 * Last-Event-ID). The server replays the backlog older connections missed
 * (up to maxStreamBacklogLimit rows, oldest first) and then streams live
 * events. Without a cursor the stream starts live-only.
 */
const eventsRoutes = new OpenAPIHono<{
  Variables: AuthContext;
}>();

const heartbeatIntervalMs = 25_000;
const queuePollIntervalMs = 200;

const getWorkspaceEventsQuerySchema = z.object({
  since: z.coerce.number().int().min(0).optional(),
});

const streamHeadersSchema = tenantHeadersSchema.extend({
  "last-event-id": z.string().regex(/^\d+$/).optional().openapi({
    description:
      "Automatic on EventSource reconnect — the id (seq) of the last received event; the since query param takes precedence.",
    example: "42",
  }),
});

const getWorkspaceEventsRoute = createRoute({
  operationId: "getWorkspaceEvents",
  method: "get",
  path: "/workspace/events",
  middleware: [
    requireLevelPermissions({
      level: "organizationWorkspace",
      permission: "event:read",
    }),
  ],
  tags: ["events"],
  summary: "Stream the active workspace's domain events (SSE)",
  description:
    "Server-sent events stream of the workspace's domain events. Each message carries the delivery envelope { id (seq), type, workspaceId, occurredAt, payload } — payloads are notification-only (the entity id keyed per entity); refetch state through the entity's normal GET endpoint and the workspace activity feed. Message ids are event seqs: reconnect with since (or Last-Event-ID) to replay missed events before live fan-out resumes. Requires membership of the workspace's organization and event:read.",
  request: {
    headers: streamHeadersSchema,
    query: getWorkspaceEventsQuerySchema,
  },
  responses: {
    200: {
      description:
        "text/event-stream: backlog (oldest first) when a cursor is supplied, then live events; a : keep-alive comment every 25s holds the connection",
      content: {
        "text/event-stream": {
          schema: z.object({ connected: z.boolean() }).openapi({
            description: "Connection marker; event messages follow",
          }),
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
        "Missing or invalid tenant headers, not a member of the organization/workspace, or the caller's roles do not grant event:read",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
  },
});

eventsRoutes.openapi(getWorkspaceEventsRoute, (c) => {
  const { workspaceId } = requireWorkspaceContext(c);
  const { since } = c.req.valid("query");
  const lastEventId = c.req.valid("header")["last-event-id"];
  const cursor =
    since ?? (lastEventId !== undefined ? Number(lastEventId) : undefined);

  return streamSSE(c, async (stream) => {
    // Marker so clients (and tests) can tell the stream is up; the id is the
    // cursor they can reconnect with immediately.
    await stream.writeSSE({
      data: JSON.stringify({ connected: true, cursor: cursor ?? null }),
    });

    // Backlog first, oldest first, so a reconnecting client catches up
    // before live traffic arrives.
    if (cursor !== undefined) {
      const { events } = await new DomainEventsService(
        db,
      ).getWorkspaceEventsSince({
        workspaceId,
        since: cursor,
        limit: maxStreamBacklogLimit,
      });

      for (const event of events) {
        await stream.writeSSE(toSseMessage(event));
      }
    }

    // Live fan-out: the registry pushes into a queue this loop drains, so a
    // slow consumer never blocks the bus.
    const queue: SseMessage[] = [];
    const unregister = registerSseClient(workspaceId, {
      push: (message) => {
        queue.push(message);
      },
    });
    stream.onAbort(unregister);

    try {
      let heartbeatAt = Date.now() + heartbeatIntervalMs;
      while (!stream.aborted && !stream.closed) {
        while (queue.length > 0) {
          const message = queue.shift();
          if (message) {
            await stream.writeSSE(message);
          }
        }

        if (Date.now() >= heartbeatAt) {
          await stream.write(": keep-alive\n\n");
          heartbeatAt = Date.now() + heartbeatIntervalMs;
        }

        await stream.sleep(queuePollIntervalMs);
      }
    } catch {
      // The connection went away mid-write; fall through to cleanup.
    } finally {
      unregister();
    }
  });
});

export { eventsRoutes };
