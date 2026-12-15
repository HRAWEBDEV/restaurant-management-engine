import type { DomainEvent } from "../../db/schemas/domainEvents";
import { db } from "../../db/connect";
import { subscribeToEventBus } from "../bus";
import { KitchenTicketsService } from "../../services/kitchenTicketsService";
import { logger, toError } from "../../utils/logger";

/**
 * The kitchen subscriber (docs/plan/05-kitchen.md): Phase 5's reaction to
 * Phase 4's order events. It listens on the post-commit bus for
 * `order.course.fired` — turning the fired course (plus its courseless
 * "fire with the next course" lines) into one kitchen ticket per station
 * touched — and for `order.item.voided` — mirroring the void onto the
 * matching ticket items (queued items removed, started ones flipped to
 * `voided`).
 *
 * Idempotency lives in the schema: `(workspace_id, source_event_id,
 * station_id)` on `kitchen_tickets` makes a replayed event insert-collide
 * instead of duplicating, and the per-line uniqueness on
 * `kitchen_ticket_items.line_item_id` keeps courseless lines from doubling
 * onto a later course's tickets.
 *
 * Fire-and-forget like every channel consumer: failures are logged and
 * never fail the domain mutation.
 */
async function handleOrderEvent(event: DomainEvent): Promise<void> {
  const service = new KitchenTicketsService(db);

  if (event.type === "order.course.fired") {
    const payload = event.payload as {
      orderId?: string;
      courseId?: string;
    };

    if (!payload.orderId || !payload.courseId) {
      return;
    }

    const { createdTickets } = await service.createTicketsForFiredCourse({
      workspaceId: event.workspaceId,
      orderId: payload.orderId,
      courseId: payload.courseId,
      // The event's seq is its identity — the ticket dedupe key.
      sourceEventId: event.seq,
      actorUserId: event.actorUserId,
    });

    if (createdTickets.length > 0) {
      logger.info(
        {
          eventSeq: event.seq,
          workspaceId: event.workspaceId,
          tickets: createdTickets.length,
        },
        "kitchen tickets created from fired course",
      );
    }

    return;
  }

  if (event.type === "order.item.voided") {
    const payload = event.payload as {
      orderId?: string;
      lineItemId?: string;
    };

    if (!payload.lineItemId) {
      return;
    }

    await service.propagateLineVoid({
      workspaceId: event.workspaceId,
      lineItemId: payload.lineItemId,
      actorUserId: event.actorUserId,
    });
  }
}

let registered = false;

/**
 * Registers the kitchen subscriber on the post-commit bus. Idempotent;
 * called by src/events/channels.ts at startup (and by tests that need it).
 */
function registerKitchenSubscriber() {
  if (registered) {
    return;
  }

  registered = true;

  subscribeToEventBus((event) => {
    if (event.type !== "order.course.fired" && event.type !== "order.item.voided") {
      return;
    }

    void handleOrderEvent(event).catch((err: unknown) => {
      logger.error(
        { err: toError(err), eventSeq: event.seq },
        "kitchen subscriber failed",
      );
    });
  });
}

export { registerKitchenSubscriber };
