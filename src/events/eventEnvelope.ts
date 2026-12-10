import { z } from "@hono/zod-openapi";
import type { DomainEvent } from "../db/schemas/domainEvents";

/**
 * The delivery envelope every channel consumer emits — the shape both SSE
 * data payloads and webhook POST bodies carry. `id` is the event's seq, the
 * cursor clients reconnect with (`since=` / Last-Event-ID).
 */
const domainEventEnvelopeSchema = z.object({
  id: z.number().int().openapi({
    description: "The event's seq — the reconnect cursor (since / Last-Event-ID)",
    example: 42,
  }),
  type: z.string().openapi({
    description: "Dotted domain.entity.action type",
    example: "catalog.category.created",
  }),
  workspaceId: z.uuid().openapi({
    description: "The workspace the event belongs to",
  }),
  occurredAt: z.date().openapi({
    description: "When the change was committed",
  }),
  payload: z.record(z.string(), z.unknown()).openapi({
    description:
      "Notification-only: the entity id keyed per entity (e.g. categoryId). Refetch the entity through its normal GET endpoint.",
    example: { categoryId: "f47ac10b-58cc-4372-a567-0e02b2c3d479" },
  }),
});

type DomainEventEnvelope = z.infer<typeof domainEventEnvelopeSchema>;

/** Projects a stored event row into the channel envelope. */
function toDomainEventEnvelope(event: DomainEvent): DomainEventEnvelope {
  return {
    id: event.seq,
    type: event.type,
    workspaceId: event.workspaceId,
    occurredAt: event.occurredAt,
    payload: event.payload,
  };
}

export type { DomainEventEnvelope };
export { domainEventEnvelopeSchema, toDomainEventEnvelope };
