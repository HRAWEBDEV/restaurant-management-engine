import type { DomainEvent } from "../db/schemas/domainEvents";
import { logger, toError } from "../utils/logger";

type EventBusSubscriber = (event: DomainEvent) => void | Promise<void>;

const subscribers = new Set<EventBusSubscriber>();

/**
 * In-process post-commit bus. Services write the `domain_events` row on the
 * mutation's transaction and call `dispatchDomainEvent` only after it
 * commits; channel consumers (SSE fan-out, webhook enqueue) subscribe here.
 *
 * Dispatch is fire-and-forget: each subscriber runs on its own, a rejection
 * or throw is logged and never propagates — consumers must never fail a
 * domain mutation.
 */
function subscribeToEventBus(subscriber: EventBusSubscriber) {
  subscribers.add(subscriber);
  return () => {
    subscribers.delete(subscriber);
  };
}

/** Fans a committed event out to every subscriber; never throws. */
function dispatchDomainEvent(event: DomainEvent) {
  for (const subscriber of subscribers) {
    try {
      const result = subscriber(event);
      if (result instanceof Promise) {
        result.catch((err: unknown) => {
          logger.error({ err: toError(err) }, "event bus subscriber failed");
        });
      }
    } catch (err) {
      logger.error({ err: toError(err) }, "event bus subscriber failed");
    }
  }
}

/** Test isolation: detaches every registered subscriber. */
function resetEventBus() {
  subscribers.clear();
}

export type { EventBusSubscriber };
export { subscribeToEventBus, dispatchDomainEvent, resetEventBus };
