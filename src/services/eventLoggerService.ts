import type { DBExecutor } from "../db/connect";
import {
  domainEvents,
  type DomainEvent,
} from "../db/schemas/domainEvents";
import type { DomainEventPayload } from "../db/schemas/domainEvents";
import type { DomainEventType } from "../events/eventTypes";
import { InternalError } from "../utils/InternalError";

type RecordEventInput = {
  organizationId: string;
  workspaceId: string;
  type: DomainEventType;
  /** Notification-only: the entity id keyed per entity. */
  payload: DomainEventPayload;
  actorUserId: string | null;
};

/**
 * Writes append-only domain event rows — the `ActivityLogger` counterpart
 * for machine notifications. Construct it with the caller's executor
 * (`db` or a transaction) so the event is committed or rolled back with the
 * state change it describes; the caller dispatches the returned row on the
 * post-commit bus only after the transaction commits.
 *
 * The event type is the registry's literal union (src/events/eventTypes.ts),
 * so an unregistered type fails at compile time — no runtime re-validation
 * here.
 */
class EventLogger {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Inserts one domain event row and returns it. Must run in the same
   * transaction as the mutation; payloads stay notification-only.
   */
  async record(input: RecordEventInput): Promise<DomainEvent> {
    const [event] = await this.db
      .insert(domainEvents)
      .values({
        organizationId: input.organizationId,
        workspaceId: input.workspaceId,
        type: input.type,
        payload: input.payload,
        actorUserId: input.actorUserId,
      })
      .returning();

    if (!event) {
      throw new InternalError("failed to write domain event");
    }

    return event;
  }
}

export type { RecordEventInput };
export { EventLogger };
