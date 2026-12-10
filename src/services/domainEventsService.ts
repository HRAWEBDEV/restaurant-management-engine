import { and, asc, eq, gt } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  domainEvents,
  type DomainEvent,
} from "../db/schemas/domainEvents";

type GetWorkspaceEventsSinceProps = {
  workspaceId: string;
  /** Reconnect cursor: only events with a seq greater than this are returned. */
  since: number;
  limit?: number;
};

type GetWorkspaceEventsResponse = {
  events: DomainEvent[];
};

const defaultStreamBacklogLimit = 200;
const maxStreamBacklogLimit = 500;

/**
 * Read access to the append-only domain event log. Writes stay with
 * `EventLogger` on each mutation's transaction; this service backs the SSE
 * backlog replay (a reconnecting client catches up through it with the
 * `since` seq cursor) and, later, replay tooling.
 */
class DomainEventsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns the workspace's events after the given seq, oldest first — the
   * backlog a reconnecting SSE client replays before live fan-out starts.
   * When more rows exist than the limit, the client reconnects with the
   * last received seq as its new cursor.
   */
  async getWorkspaceEventsSince(
    props: GetWorkspaceEventsSinceProps,
  ): Promise<GetWorkspaceEventsResponse> {
    const limit = Math.min(
      props.limit ?? defaultStreamBacklogLimit,
      maxStreamBacklogLimit,
    );

    const events = await this.db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, props.workspaceId),
          gt(domainEvents.seq, props.since),
        ),
      )
      .orderBy(asc(domainEvents.seq))
      .limit(limit);

    return { events };
  }
}

export type {
  DomainEvent,
  GetWorkspaceEventsSinceProps,
  GetWorkspaceEventsResponse,
};
export { DomainEventsService, maxStreamBacklogLimit };
