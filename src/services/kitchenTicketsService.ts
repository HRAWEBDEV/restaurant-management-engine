import { z } from "@hono/zod-openapi";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  kitchenTickets,
  kitchenTicketStates,
  selectKitchenTicketSchema,
  type KitchenTicket,
} from "../db/schemas/kitchenTickets";
import {
  kitchenTicketItems,
  kitchenTicketItemStates,
  selectKitchenTicketItemSchema,
  type KitchenTicketItem,
} from "../db/schemas/kitchenTicketItems";
import {
  ticketItemTransitions,
} from "../db/schemas/ticketItemTransitions";
import { orders } from "../db/schemas/orders";
import { tables } from "../db/schemas/tables";
import { menuItems } from "../db/schemas/menuItems";
import { orderLineItems } from "../db/schemas/orderLineItems";
import { kitchenStations } from "../db/schemas/kitchenStations";
import { workspaces } from "../db/schemas/workspaces";
import type { DomainEvent } from "../db/schemas/domainEvents";
import { kitchenTicketActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { NotFoundError } from "../utils/NotFoundError";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";
import { KitchenStationsService } from "./kitchenStationsService";

type TicketState = (typeof kitchenTicketStates)[number];
type ItemState = (typeof kitchenTicketItemStates)[number];

/**
 * How long a served ticket stays recallable (docs/plan/05-kitchen.md scope
 * 49): beyond this window, "served" is history. A constant until a
 * workspace-level setting lands.
 */
const RECALL_WINDOW_MINUTES = 30;

/**
 * The legal edges of the ticket state machine. `bump` walks queued/
 * preparing tickets to ready (marking every live item ready) and ready
 * tickets to served; `recall` reopens a recently served ticket; `start`
 * moves queued/recalled tickets to preparing.
 */
const legalTicketTransitions: Record<TicketState, readonly TicketState[]> = {
  queued: ["preparing", "ready"],
  preparing: ["ready"],
  ready: ["served"],
  served: ["recalled"],
  recalled: ["preparing", "ready"],
};

/**
 * The legal edges of the item-level flow: queued -> preparing (started_at)
 * -> ready (bumped_at). Ticket-level bumps carry queued items straight to
 * ready (a bulk bump is one motion on the pass); void propagation is not a
 * legal edge here — it is an event-driven projection of Phase 4 line voids.
 */
const legalItemTransitions: Record<ItemState, readonly ItemState[]> = {
  queued: ["preparing"],
  preparing: ["ready"],
  ready: [],
  voided: [],
};

const ticketItemSchema = selectKitchenTicketItemSchema.extend({
  // The frozen order-line snapshot the KDS renders.
  itemName: z.string(),
  variantName: z.string().nullable(),
  quantity: z.number().int(),
  seatNumber: z.number().int().nullable(),
  note: z.string().nullable(),
  stationName: z.string().nullable(),
  /** Seconds this item has waited/been working/been done (state-dependent). */
  elapsedSeconds: z.number().int().nullable(),
});

const ticketSchema = selectKitchenTicketSchema.extend({
  orderNumber: z.number().int(),
  tableName: z.string().nullable(),
  stationName: z.string().nullable(),
  /** Seconds since the ticket appeared on the queue. */
  ageSeconds: z.number().int(),
  items: z.array(ticketItemSchema),
});

const getTicketsFiltersSchema = z.object({
  workspaceId: z.uuid(),
  stationId: z.uuid().optional(),
  // Absent = the active queue (queued/preparing/ready); present = that
  // state exactly, including the terminal served/recalled history.
  state: z.enum(kitchenTicketStates).optional(),
});

type GetTicketsFilters = z.infer<typeof getTicketsFiltersSchema>;

type GetTicketsProps = {
  filters: GetTicketsFilters;
};

const getTicketsResponseSchema = z.object({
  tickets: z.array(ticketSchema),
});

type GetTicketsResponse = z.infer<typeof getTicketsResponseSchema>;

type GetTicketByIdProps = {
  ticketId: string;
  workspaceId: string;
};

const getTicketByIdResponseSchema = z.object({
  ticket: ticketSchema.nullable(),
});

type GetTicketByIdResponse = z.infer<typeof getTicketByIdResponseSchema>;

type TicketMutationProps = {
  ticketId: string;
  workspaceId: string;
  userId: string;
};

type ItemMutationProps = TicketMutationProps & {
  itemId: string;
};

const rerouteItemSchema = z.object({
  stationId: z.uuid(),
});

type RerouteItemInput = z.infer<typeof rerouteItemSchema>;

type RerouteItemProps = ItemMutationProps & {
  stationId: string;
};

const ticketResponseSchema = z.object({
  ticket: ticketSchema.nullable(),
});

type TicketMutationResponse = z.infer<typeof ticketResponseSchema>;

type CreateTicketsForFiredCourseProps = {
  workspaceId: string;
  orderId: string;
  courseId: string | null;
  /** The committing `order.course.fired` event's seq — the dedupe key. */
  sourceEventId: number;
  actorUserId: string | null;
};

type PropagateLineVoidProps = {
  workspaceId: string;
  lineItemId: string;
  actorUserId: string | null;
};

type EventTicketsResponse = {
  /** Rows written on the caller's behalf, for logging. */
  createdTickets: KitchenTicket[];
};

type QueueTicketItem = KitchenTicketItem & {
  itemName: string;
  variantName: string | null;
  quantity: number;
  seatNumber: number | null;
  note: string | null;
  stationName: string | null;
  elapsedSeconds: number | null;
};

type QueueTicket = KitchenTicket & {
  orderNumber: number;
  tableName: string | null;
  stationName: string | null;
  ageSeconds: number;
  items: QueueTicketItem[];
};

/** Seconds between two stamps, null-safe; negative clamps to 0. */
function secondsBetween(from: Date | null, to: Date | null): number | null {
  if (!from || !to) {
    return null;
  }

  return Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));
}

/**
 * Data access service for kitchen tickets — the KDS queue, the ticket/item
 * state machines, reroute, and the two event-driven seams the kitchen
 * subscriber calls (docs/plan/05-kitchen.md).
 *
 * Ticket creation is never a route operation: the fired-course subscriber
 * generates tickets with `(workspace_id, source_event_id, station_id)` as
 * the dedupe key, so event replays collide instead of duplicating. Every
 * query is scoped by `workspaceId`; permissions are enforced by the route
 * layer. Accepts either the shared db instance or a transaction executor.
 */
class KitchenTicketsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * The queue/expedite read: tickets oldest-first with their items, the
   * frozen line snapshots, and per-item elapsed times. Without a `state`
   * filter only the active queue (queued/preparing/ready) is returned;
   * `served`/`recalled` history is read by asking for that state exactly.
   */
  async getTickets(props: GetTicketsProps): Promise<GetTicketsResponse> {
    const states: TicketState[] = props.filters.state
      ? [props.filters.state]
      : ["queued", "preparing", "ready"];

    const ticketRows = await this.db
      .select({
        ticket: kitchenTickets,
        orderNumber: orders.orderNumber,
        tableName: tables.name,
        stationName: kitchenStations.name,
      })
      .from(kitchenTickets)
      .innerJoin(orders, eq(orders.id, kitchenTickets.orderId))
      .leftJoin(tables, eq(tables.id, kitchenTickets.tableId))
      .leftJoin(kitchenStations, eq(kitchenStations.id, kitchenTickets.stationId))
      .where(
        and(
          eq(kitchenTickets.workspaceId, props.filters.workspaceId),
          inArray(kitchenTickets.state, states),
          props.filters.stationId
            ? eq(kitchenTickets.stationId, props.filters.stationId)
            : undefined,
        ),
      )
      .orderBy(asc(kitchenTickets.createdAt));

    const tickets = await this.assembleQueueTickets(
      props.filters.workspaceId,
      ticketRows,
    );

    return { tickets };
  }

  /**
   * A single ticket in the queue read's shape, scoped to the workspace.
   * Returns null when the id is unknown or belongs to another workspace.
   */
  async getTicketById(
    props: GetTicketByIdProps,
  ): Promise<GetTicketByIdResponse> {
    const [row] = await this.db
      .select({
        ticket: kitchenTickets,
        orderNumber: orders.orderNumber,
        tableName: tables.name,
        stationName: kitchenStations.name,
      })
      .from(kitchenTickets)
      .innerJoin(orders, eq(orders.id, kitchenTickets.orderId))
      .leftJoin(tables, eq(tables.id, kitchenTickets.tableId))
      .leftJoin(kitchenStations, eq(kitchenStations.id, kitchenTickets.stationId))
      .where(
        and(
          eq(kitchenTickets.id, props.ticketId),
          eq(kitchenTickets.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    if (!row) {
      return { ticket: null };
    }

    const [ticket] = await this.assembleQueueTickets(props.workspaceId, [row]);

    return { ticket: ticket ?? null };
  }

  /**
   * Starts a ticket (`POST .../start`): queued/recalled -> preparing, and
   * every queued item goes to preparing with its `started_at` stamped and a
   * transition row written. Emits `kitchen.ticket.updated`.
   *
   * Returns null when the ticket does not exist in this workspace.
   */
  async startTicket(props: TicketMutationProps): Promise<TicketMutationResponse> {
    return this.mutateTicketState(props, "preparing", (ticket) => {
      if (!legalTicketTransitions[ticket.state].includes("preparing")) {
        throw new ConflictError(
          `illegal kitchen ticket state transition from "${ticket.state}" to "preparing"`,
        );
      }

      return {
        summary: "started kitchen ticket",
        action: "updated" as const,
        eventType: "kitchen.ticket.updated" as const,
      };
    }, {
      // The cook picked the ticket up: its queued items start working.
      itemPlan: { fromStates: ["queued"], toState: "preparing", stamp: "start" },
    });
  }

  /**
   * Bumps a ticket (`POST .../bump`): queued/preparing -> ready marks every
   * live (non-voided) item ready with `bumped_at` and transition rows
   * (queued items jump straight to ready — a bulk bump is one motion on the
   * pass), then emits `kitchen.ticket.ready`. A second bump on a ready
   * ticket is the expo's terminal bump: ready -> served, emitting
   * `kitchen.ticket.served`.
   *
   * Returns null when the ticket does not exist in this workspace.
   */
  async bumpTicket(props: TicketMutationProps): Promise<TicketMutationResponse> {
    const { ticket: existing } = await this.getTicketById({
      ticketId: props.ticketId,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { ticket: null };
    }

    if (existing.state === "ready") {
      return this.mutateTicketState(props, "served", () => ({
        summary: "served kitchen ticket",
        action: "served" as const,
        eventType: "kitchen.ticket.served" as const,
      }));
    }

    return this.mutateTicketState(props, "ready", (ticket) => {
      if (!legalTicketTransitions[ticket.state].includes("ready")) {
        throw new ConflictError(
          `illegal kitchen ticket state transition from "${ticket.state}" to "ready"`,
        );
      }

      return {
        summary: "bumped kitchen ticket to ready",
        action: "ready" as const,
        eventType: "kitchen.ticket.ready" as const,
      };
    }, {
      // The bulk bump carries queued items straight to ready.
      itemPlan: { fromStates: ["queued", "preparing"], toState: "ready", stamp: "bump" },
    });
  }

  /**
   * Recalls a recently served ticket (`POST .../recall`): served ->
   * recalled within the recall window; beyond it, served is history and the
   * recall is a 409. Every ready item re-queues (timers cleared, transition
   * rows written) so the cook starts the ticket again. Emits
   * `kitchen.ticket.recalled`.
   *
   * Returns null when the ticket does not exist in this workspace.
   */
  async recallTicket(
    props: TicketMutationProps,
  ): Promise<TicketMutationResponse> {
    const { ticket: existing } = await this.getTicketById({
      ticketId: props.ticketId,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { ticket: null };
    }

    if (existing.state !== "served") {
      throw new ConflictError(
        `only a served ticket can be recalled; this ticket is "${existing.state}"`,
      );
    }

    const servedAgeSeconds = secondsBetween(existing.updatedAt, new Date());

    if (
      servedAgeSeconds !== null &&
      servedAgeSeconds > RECALL_WINDOW_MINUTES * 60
    ) {
      throw new ConflictError(
        `served tickets are only recallable for ${RECALL_WINDOW_MINUTES} minutes`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { ticket: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    await this.db.transaction(async (tx) => {
      const [recalled] = await tx
        .update(kitchenTickets)
        .set({ state: "recalled" })
        .where(
          and(
            eq(kitchenTickets.id, props.ticketId),
            eq(kitchenTickets.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!recalled) {
        throw new InternalError("kitchen ticket recall returned no row");
      }

      const items = await tx
        .select()
        .from(kitchenTicketItems)
        .where(
          and(
            eq(kitchenTicketItems.ticketId, props.ticketId),
            eq(kitchenTicketItems.state, "ready"),
          ),
        );

      for (const item of items) {
        await this.transitionItemInTx(tx, {
          item,
          toState: "queued",
          actorUserId: props.userId,
          reason: "recalled",
          patch: { startedAt: null, bumpedAt: null, state: "queued" },
        });
      }

      await new ActivityLogger(tx).recordChange(kitchenTicketActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "recalled",
        entityId: recalled.id,
        before: existing,
        after: recalled,
        summary: `${actorLabel} recalled kitchen ticket (${items.length} items re-queued)`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "kitchen.ticket.recalled",
        payload: {
          ticketId: recalled.id,
          orderId: recalled.orderId,
          stationId: recalled.stationId,
        },
        actorUserId: props.userId,
      });

      dispatchDomainEvent(event);
    });

    return this.getTicketById({
      ticketId: props.ticketId,
      workspaceId: props.workspaceId,
    });
  }

  /**
   * Starts one ticket item (`POST .../items/{itemId}/start`): queued ->
   * preparing with `started_at` stamped and a transition row written. A
   * queued ticket whose first item starts follows to preparing. Emits
   * `kitchen.ticket.updated`.
   *
   * Returns null when the ticket or item does not exist in this workspace.
   */
  async startTicketItem(
    props: ItemMutationProps,
  ): Promise<TicketMutationResponse> {
    return this.mutateTicketItem(props, async (item) => {
      if (!legalItemTransitions[item.state].includes("preparing")) {
        throw new ConflictError(
          `illegal kitchen ticket item transition from "${item.state}" to "preparing"`,
        );
      }

      return {
        toState: "preparing" as const,
        patch: {
          state: "preparing" as const,
          startedAt: new Date(),
        },
      };
    });
  }

  /**
   * Bumps one ticket item (`POST .../items/{itemId}/bump`): preparing ->
   * ready with `bumped_at` stamped and a transition row written. When every
   * live item of the ticket is ready, the ticket follows to ready and
   * `kitchen.ticket.ready` emits (otherwise `kitchen.ticket.updated`).
   *
   * Returns null when the ticket or item does not exist in this workspace.
   */
  async bumpTicketItem(
    props: ItemMutationProps,
  ): Promise<TicketMutationResponse> {
    return this.mutateTicketItem(props, async (item) => {
      if (!legalItemTransitions[item.state].includes("ready")) {
        throw new ConflictError(
          `illegal kitchen ticket item transition from "${item.state}" to "ready"`,
        );
      }

      return {
        toState: "ready" as const,
        patch: {
          state: "ready" as const,
          bumpedAt: new Date(),
        },
      };
    });
  }

  /**
   * Re-routes a ticket item to another station (`POST .../reroute { stationId }`):
   * allowed while the item has not been bumped (queued/preparing). A
   * transition row with equal from/to states and the destination named in
   * `reason` records the move. Emits `kitchen.ticket.updated`.
   *
   * Returns null when the ticket or item does not exist in this workspace.
   */
  async rerouteTicketItem(
    props: RerouteItemProps,
  ): Promise<TicketMutationResponse> {
    const [station] = await this.db
      .select({ id: kitchenStations.id })
      .from(kitchenStations)
      .where(
        and(
          eq(kitchenStations.id, props.stationId),
          eq(kitchenStations.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    if (!station) {
      throw new NotFoundError("station not found in this workspace");
    }

    return this.mutateTicketItem(props, async (item) => {
      if (item.state === "ready" || item.state === "voided") {
        throw new ConflictError(
          `a ${item.state} ticket item cannot be rerouted`,
        );
      }

      const [stationName] = await this.db
        .select({ name: kitchenStations.name })
        .from(kitchenStations)
        .where(eq(kitchenStations.id, props.stationId))
        .limit(1);

      return {
        toState: item.state,
        patch: { stationId: props.stationId },
        reason: `rerouted to ${stationName?.name ?? "another station"}`,
      };
    });
  }

  /**
   * Event seam (called by the kitchen subscriber, never a route): turns one
   * committed `order.course.fired` event into routed kitchen tickets —
   * one per station touched by the course's fired lines plus the
   * courseless "fire with the next course" lines that no earlier ticket
   * claimed yet. Idempotent by construction: `(workspace_id,
   * source_event_id, station_id)` collides on replay, and the per-line
   * uniqueness on `kitchen_ticket_items.line_item_id` keeps courseless
   * lines from doubling onto a later course's tickets.
   *
   * Ticket creation writes its activity rows with `source: "event"` (the
   * actor is the firing user when the event carries one) and emits
   * `kitchen.ticket.created` per new ticket, dispatched post-commit.
   */
  async createTicketsForFiredCourse(
    props: CreateTicketsForFiredCourseProps,
  ): Promise<EventTicketsResponse> {
    const [order] = await this.db
      .select({
        id: orders.id,
        tableId: orders.tableId,
      })
      .from(orders)
      .where(
        and(
          eq(orders.id, props.orderId),
          eq(orders.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    if (!order) {
      return { createdTickets: [] };
    }

    // The course's fired lines plus unclaimed courseless ones
    // (fire-with-next). The anti-join on kitchen_ticket_items excludes
    // lines an earlier course's ticket already claimed.
    const candidateLines = await this.db
      .select({
        line: orderLineItems,
        itemStationId: menuItems.stationId,
      })
      .from(orderLineItems)
      .innerJoin(menuItems, eq(menuItems.id, orderLineItems.menuItemId))
      .leftJoin(
        kitchenTicketItems,
        eq(kitchenTicketItems.lineItemId, orderLineItems.id),
      )
      .where(
        and(
          eq(orderLineItems.orderId, props.orderId),
          eq(orderLineItems.status, "fired"),
          or(
            props.courseId
              ? eq(orderLineItems.courseId, props.courseId)
              : undefined,
            isNull(orderLineItems.courseId),
          ),
          isNull(kitchenTicketItems.id),
        ),
      );

    if (candidateLines.length === 0) {
      return { createdTickets: [] };
    }

    const actorLabel = props.actorUserId
      ? await this.getActorLabel(props.actorUserId)
      : "kitchen automation";
    const stationsService = new KitchenStationsService(this.db);

    const createdTickets = await this.db.transaction(async (tx) => {
      const organizationId = await this.getWorkspaceOrganizationId(
        props.workspaceId,
      );

      if (!organizationId) {
        return [];
      }

      // Group by station: the menu item's station_id; null routes to the
      // default station (first by position, or the auto-created Expo
      // catch-all), resolved inside the transaction on first use.
      const byStation = new Map<string, typeof candidateLines>();
      let defaultStationId: string | null = null;

      for (const candidate of candidateLines) {
        const resolvedStationId: string | null =
          candidate.itemStationId ??
          defaultStationId ??
          (await this.resolveDefaultStationInTx(
            stationsService,
            tx,
            props.workspaceId,
          ));

        if (!resolvedStationId) {
          throw new InternalError(
            "no default kitchen station could be resolved",
          );
        }

        const stationId: string = resolvedStationId;

        if (candidate.itemStationId === null) {
          defaultStationId = stationId;
        }

        const bucket = byStation.get(stationId);

        if (bucket) {
          bucket.push(candidate);
        } else {
          byStation.set(stationId, [candidate]);
        }
      }

      const created: KitchenTicket[] = [];

      for (const [stationId, lines] of byStation) {
        // Dedupe by construction: the replayed event's insert collides on
        // (workspace_id, source_event_id, station_id); the pre-check also
        // covers the deleted-station null.
        const stationFilter = stationId
          ? eq(kitchenTickets.stationId, stationId)
          : isNull(kitchenTickets.stationId);

        let [ticket] = await tx
          .select()
          .from(kitchenTickets)
          .where(
            and(
              eq(kitchenTickets.workspaceId, props.workspaceId),
              eq(kitchenTickets.sourceEventId, props.sourceEventId),
              stationFilter,
            ),
          )
          .limit(1);

        let isNewTicket = false;

        if (!ticket) {
          const [inserted] = await tx
            .insert(kitchenTickets)
            .values({
              workspaceId: props.workspaceId,
              orderId: order.id,
              courseId: props.courseId,
              tableId: order.tableId,
              stationId,
              state: "queued",
              sourceEventId: props.sourceEventId,
            })
            .onConflictDoNothing({
              target: [
                kitchenTickets.workspaceId,
                kitchenTickets.sourceEventId,
                kitchenTickets.stationId,
              ],
            })
            .returning();

          if (inserted) {
            ticket = inserted;
            isNewTicket = true;
          } else {
            // Lost a create race: re-read.
            [ticket] = await tx
              .select()
              .from(kitchenTickets)
              .where(
                and(
                  eq(kitchenTickets.workspaceId, props.workspaceId),
                  eq(kitchenTickets.sourceEventId, props.sourceEventId),
                  stationFilter,
                ),
              )
              .limit(1);
          }
        }

        if (!ticket) {
          continue;
        }

        const insertedItems = await tx
          .insert(kitchenTicketItems)
          .values(
            lines.map((candidate) => ({
              ticketId: ticket.id,
              lineItemId: candidate.line.id,
              stationId,
              state: "queued" as const,
            })),
          )
          .onConflictDoNothing({ target: kitchenTicketItems.lineItemId })
          .returning();

        if (insertedItems.length === 0) {
          if (isNewTicket) {
            // Every line was claimed concurrently; the shell ticket dies.
            await tx.delete(kitchenTickets).where(eq(kitchenTickets.id, ticket.id));
          }

          continue;
        }

        if (isNewTicket) {
          await new ActivityLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            actorUserId: props.actorUserId,
            actorLabel,
            source: "event",
            action: "created",
            entityType: kitchenTicketActivity.entityType,
            entityId: ticket.id,
            summary: `${actorLabel} created kitchen ticket for ${lines.length} item(s) from order #${props.orderId}`,
          });

          const event = await new EventLogger(tx).record({
            organizationId,
            workspaceId: props.workspaceId,
            type: "kitchen.ticket.created",
            payload: {
              ticketId: ticket.id,
              orderId: ticket.orderId,
              courseId: ticket.courseId,
              stationId: ticket.stationId,
            },
            actorUserId: props.actorUserId,
          });

          dispatchDomainEvent(event);
        }

        created.push(ticket);
      }

      return created;
    });

    return { createdTickets };
  }

  /**
   * Event seam (called by the kitchen subscriber, never a route): mirrors a
   * Phase 4 line void onto its ticket items — a never-started (queued) item
   * is removed outright, a started one flips to `voided` with a transition
   * row. A ticket with no live items left is deleted; otherwise its state
   * is re-derived (all remaining live items ready -> ready). Emits
   * `kitchen.ticket.updated` for surviving tickets.
   */
  async propagateLineVoid(
    props: PropagateLineVoidProps,
  ): Promise<EventTicketsResponse> {
    const affected = await this.db
      .select({ item: kitchenTicketItems, ticket: kitchenTickets })
      .from(kitchenTicketItems)
      .innerJoin(kitchenTickets, eq(kitchenTickets.id, kitchenTicketItems.ticketId))
      .where(
        and(
          eq(kitchenTicketItems.lineItemId, props.lineItemId),
          eq(kitchenTickets.workspaceId, props.workspaceId),
        ),
      );

    const liveItems = affected.filter((row) => row.item.state !== "voided");

    if (liveItems.length === 0) {
      return { createdTickets: [] };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { createdTickets: [] };
    }

    const events = await this.db.transaction(async (tx) => {
      const emitted: DomainEvent[] = [];
      const touchedTickets = new Map<string, KitchenTicket>();

      for (const { item, ticket } of liveItems) {
        touchedTickets.set(ticket.id, ticket);

        if (item.state === "queued") {
          // Never started: the row goes; no transition trail to keep.
          await tx
            .delete(kitchenTicketItems)
            .where(eq(kitchenTicketItems.id, item.id));
          continue;
        }

        await this.transitionItemInTx(tx, {
          item,
          toState: "voided",
          actorUserId: props.actorUserId,
          reason: "order line voided",
          patch: { state: "voided" },
        });
      }

      for (const [ticketId, ticket] of touchedTickets) {
        const [live] = await tx
          .select({ count: kitchenTicketItems.id })
          .from(kitchenTicketItems)
          .where(
            and(
              eq(kitchenTicketItems.ticketId, ticketId),
              or(
                eq(kitchenTicketItems.state, "queued"),
                eq(kitchenTicketItems.state, "preparing"),
                eq(kitchenTicketItems.state, "ready"),
              ),
            ),
          )
          .limit(1);

        if (!live) {
          // Nothing left to cook: the projection follows the order.
          await tx.delete(kitchenTickets).where(eq(kitchenTickets.id, ticketId));
          continue;
        }

        if (["served", "recalled"].includes(ticket.state)) {
          continue;
        }

        const refreshed = await this.refreshTicketStateInTx(tx, {
          ticket,
          organizationId,
          actorUserId: props.actorUserId,
        });

        if (refreshed) {
          emitted.push(refreshed);
        }
      }

      return emitted;
    });

    for (const event of events) {
      dispatchDomainEvent(event);
    }

    return { createdTickets: [] };
  }

  /**
   * Shared ticket-level mutation: loads the ticket, hands it to the
   * caller's transition plan, applies the state change plus the item work
   * the plan stamps (start/bump/none) inside one transaction, and re-reads
   * the queue view. Null (not found) and conflict decisions belong to the
   * plan.
   */
  private async mutateTicketState(
    props: TicketMutationProps,
    toState: TicketState,
    plan: (
      ticket: QueueTicket,
    ) => {
      summary: string;
      action: "updated" | "ready" | "served";
      eventType: "kitchen.ticket.updated" | "kitchen.ticket.ready" | "kitchen.ticket.served";
    },
    options: {
      itemPlan?: {
        fromStates: ItemState[];
        toState: ItemState;
        stamp: "start" | "bump";
      };
    } = {},
  ): Promise<TicketMutationResponse> {
    const { ticket: existing } = await this.getTicketById({
      ticketId: props.ticketId,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { ticket: null };
    }

    const decision = plan(existing);
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { ticket: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);
    const now = new Date();

    await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(kitchenTickets)
        .set({ state: toState })
        .where(
          and(
            eq(kitchenTickets.id, props.ticketId),
            eq(kitchenTickets.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!updated) {
        throw new InternalError("kitchen ticket state change returned no row");
      }

      const itemPlan = options.itemPlan;

      if (itemPlan) {
        const items = await tx
          .select()
          .from(kitchenTicketItems)
          .where(
            and(
              eq(kitchenTicketItems.ticketId, props.ticketId),
              inArray(kitchenTicketItems.state, itemPlan.fromStates),
            ),
          );

        for (const item of items) {
          const patch: Partial<
            Pick<KitchenTicketItem, "state" | "startedAt" | "bumpedAt">
          > = { state: itemPlan.toState };

          if (itemPlan.stamp === "start") {
            patch.startedAt = now;
          } else {
            patch.bumpedAt = now;
            // A queued item bumped in bulk never had a start stamp.
            patch.startedAt = item.startedAt ?? now;
          }

          await this.transitionItemInTx(tx, {
            item,
            toState: itemPlan.toState,
            actorUserId: props.userId,
            patch,
          });
        }
      }

      await new ActivityLogger(tx).recordChange(kitchenTicketActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: decision.action,
        entityId: updated.id,
        before: existing,
        after: updated,
        summary: `${actorLabel} ${decision.summary}`,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: decision.eventType,
        payload: {
          ticketId: updated.id,
          orderId: updated.orderId,
          stationId: updated.stationId,
        },
        actorUserId: props.userId,
      });

      dispatchDomainEvent(event);
    });

    return this.getTicketById({
      ticketId: props.ticketId,
      workspaceId: props.workspaceId,
    });
  }

  /**
   * Shared item-level mutation: loads the item inside its workspace-scoped
   * ticket, hands it to the caller's transition plan, applies the patch and
   * the transition row, re-derives the ticket state (queued -> preparing on
   * a first start; all-live-items-ready -> ready on a bump), and re-reads
   * the queue view.
   */
  private async mutateTicketItem(
    props: ItemMutationProps,
    plan: (
      item: KitchenTicketItem,
    ) => Promise<{
      toState: ItemState;
      patch: Partial<Pick<KitchenTicketItem, "state" | "startedAt" | "bumpedAt" | "stationId">>;
      reason?: string;
    }>,
  ): Promise<TicketMutationResponse> {
    const { ticket: existingTicket } = await this.getTicketById({
      ticketId: props.ticketId,
      workspaceId: props.workspaceId,
    });

    if (!existingTicket) {
      return { ticket: null };
    }

    const [item] = await this.db
      .select()
      .from(kitchenTicketItems)
      .where(
        and(
          eq(kitchenTicketItems.id, props.itemId),
          eq(kitchenTicketItems.ticketId, props.ticketId),
        ),
      )
      .limit(1);

    if (!item) {
      return { ticket: null };
    }

    const decision = await plan(item);
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { ticket: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    await this.db.transaction(async (tx) => {
      const updatedItem = await this.transitionItemInTx(tx, {
        item,
        toState: decision.toState,
        actorUserId: props.userId,
        reason: decision.reason ?? null,
        patch: decision.patch,
      });

      const refreshedEvent = await this.refreshTicketStateInTx(tx, {
        ticket: existingTicket,
        organizationId,
        actorUserId: props.userId,
        // The ticket whose item just started is being worked on.
        preparingHint: updatedItem.state === "preparing",
        actorSummary: `${actorLabel} ${decision.toState} item "${updatedItem.id}"`,
      });

      if (!refreshedEvent) {
        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "kitchen.ticket.updated",
          payload: {
            ticketId: existingTicket.id,
            orderId: existingTicket.orderId,
            stationId: existingTicket.stationId,
          },
          actorUserId: props.userId,
        });

        dispatchDomainEvent(event);
      }
    });

    return this.getTicketById({
      ticketId: props.ticketId,
      workspaceId: props.workspaceId,
    });
  }

  /**
   * Re-derives a non-terminal ticket's state from its live items and, when
   * it changed, writes the `kitchen.ticket.ready` (all live items ready) or
   * `kitchen.ticket.updated` event. Returns the emitted event, or null when
   * the state did not change.
   */
  private async refreshTicketStateInTx(
    tx: DBExecutor,
    props: {
      ticket: KitchenTicket;
      organizationId: string;
      actorUserId: string | null;
      actorSummary?: string;
      /** Set when an item just started, to drive queued -> preparing. */
      preparingHint?: boolean;
    },
  ): Promise<DomainEvent | null> {
    if (!["queued", "preparing", "ready"].includes(props.ticket.state)) {
      return null;
    }

    const liveItems = await tx
      .select()
      .from(kitchenTicketItems)
      .where(eq(kitchenTicketItems.ticketId, props.ticket.id));

    const live = liveItems.filter((item) => item.state !== "voided");

    if (live.length === 0) {
      return null;
    }

    const allReady = live.every((item) => item.state === "ready");
    const anyPreparing =
      props.preparingHint === true ||
      live.some((item) => item.state === "preparing");

    const derived: TicketState = allReady
      ? "ready"
      : anyPreparing
        ? "preparing"
        : props.ticket.state;

    if (derived === props.ticket.state) {
      return null;
    }

    const [updated] = await tx
      .update(kitchenTickets)
      .set({ state: derived })
      .where(eq(kitchenTickets.id, props.ticket.id))
      .returning();

    if (!updated) {
      throw new InternalError("kitchen ticket state refresh returned no row");
    }

    const event = await new EventLogger(tx).record({
      organizationId: props.organizationId,
      workspaceId: props.ticket.workspaceId,
      type: derived === "ready" ? "kitchen.ticket.ready" : "kitchen.ticket.updated",
      payload: {
        ticketId: updated.id,
        orderId: updated.orderId,
        stationId: updated.stationId,
      },
      actorUserId: props.actorUserId,
    });

    return event;
  }

  /**
   * Applies one item patch and appends its transition row. Must run in the
   * caller's transaction; the transition is the timing record Phase 8
   * subtracts over.
   */
  private async transitionItemInTx(
    tx: DBExecutor,
    props: {
      item: KitchenTicketItem;
      toState: ItemState;
      actorUserId: string | null;
      reason?: string | null;
      patch: Partial<
        Pick<KitchenTicketItem, "state" | "startedAt" | "bumpedAt" | "stationId">
      >;
    },
  ): Promise<KitchenTicketItem> {
    const [updated] = await tx
      .update(kitchenTicketItems)
      .set(props.patch)
      .where(eq(kitchenTicketItems.id, props.item.id))
      .returning();

    if (!updated) {
      throw new InternalError("kitchen ticket item update returned no row");
    }

    await tx.insert(ticketItemTransitions).values({
      ticketItemId: props.item.id,
      fromState: props.item.state,
      toState: props.toState,
      reason: props.reason ?? null,
      actorUserId: props.actorUserId,
    });

    return updated;
  }

  /**
   * Joins the ticket rows with their items (each carrying the frozen order
   * line snapshot and its elapsed time) into the queue-read shape.
   */
  private async assembleQueueTickets(
    workspaceId: string,
    rows: {
      ticket: KitchenTicket;
      orderNumber: number;
      tableName: string | null;
      stationName: string | null;
    }[],
  ): Promise<QueueTicket[]> {
    if (rows.length === 0) {
      return [];
    }

    const ticketIds = rows.map((row) => row.ticket.id);
    const now = new Date();

    const itemRows = await this.db
      .select({
        item: kitchenTicketItems,
        itemName: orderLineItems.itemName,
        variantName: orderLineItems.variantName,
        quantity: orderLineItems.quantity,
        seatNumber: orderLineItems.seatNumber,
        note: orderLineItems.note,
        stationName: kitchenStations.name,
      })
      .from(kitchenTicketItems)
      .innerJoin(
        orderLineItems,
        eq(orderLineItems.id, kitchenTicketItems.lineItemId),
      )
      .leftJoin(kitchenStations, eq(kitchenStations.id, kitchenTicketItems.stationId))
      .where(inArray(kitchenTicketItems.ticketId, ticketIds))
      .orderBy(asc(kitchenTicketItems.createdAt));

    const itemsByTicket = new Map<string, QueueTicketItem[]>();

    for (const row of itemRows) {
      const elapsed = this.itemElapsedSeconds(row.item, now);
      const queueItem: QueueTicketItem = {
        ...row.item,
        itemName: row.itemName,
        variantName: row.variantName,
        quantity: row.quantity,
        seatNumber: row.seatNumber,
        note: row.note,
        stationName: row.stationName,
        elapsedSeconds: elapsed,
      };

      const bucket = itemsByTicket.get(row.item.ticketId);

      if (bucket) {
        bucket.push(queueItem);
      } else {
        itemsByTicket.set(row.item.ticketId, [queueItem]);
      }
    }

    return rows.map((row) => {
      const ageSeconds = secondsBetween(row.ticket.createdAt, now) ?? 0;

      return {
        ...row.ticket,
        orderNumber: row.orderNumber,
        tableName: row.tableName,
        stationName: row.stationName,
        ageSeconds,
        items: itemsByTicket.get(row.ticket.id) ?? [],
      };
    });
  }

  /**
   * Expediting math (scope 50): queued items have waited since they
   * appeared, preparing items since their start stamp, ready items report
   * their total prep time; voided items report nothing.
   */
  private itemElapsedSeconds(item: KitchenTicketItem, now: Date) {
    switch (item.state) {
      case "queued":
        return secondsBetween(item.createdAt, now);
      case "preparing":
        return secondsBetween(item.startedAt, now);
      case "ready":
        return secondsBetween(item.startedAt ?? item.createdAt, item.bumpedAt);
      case "voided":
        return null;
    }
  }

  private async resolveDefaultStationInTx(
    stationsService: KitchenStationsService,
    tx: DBExecutor,
    workspaceId: string,
  ): Promise<string | null> {
    const station = await stationsService.resolveDefaultStation({
      workspaceId,
      executor: tx,
    });

    return station?.id ?? null;
  }

  /**
   * Resolves the organization a workspace belongs to, for the audit rows'
   * tenant scope. Returns null when the workspace does not exist.
   */
  private async getWorkspaceOrganizationId(workspaceId: string) {
    const [workspace] = await this.db
      .select({ organizationId: workspaces.organizationId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    return workspace?.organizationId ?? null;
  }

  /**
   * Snapshot label for the audit row; survives later user renames/deletes.
   */
  private async getActorLabel(userId: string) {
    const { user: actor } = await new UsersService(this.db).getUserById({
      id: userId,
    });

    return actor?.name ?? "unknown user";
  }
}

export type {
  GetTicketsProps,
  GetTicketsFilters,
  GetTicketsResponse,
  GetTicketByIdProps,
  GetTicketByIdResponse,
  TicketMutationProps,
  ItemMutationProps,
  RerouteItemInput,
  RerouteItemProps,
  TicketMutationResponse,
  CreateTicketsForFiredCourseProps,
  PropagateLineVoidProps,
  EventTicketsResponse,
  QueueTicket,
  QueueTicketItem,
  TicketState,
  ItemState,
};
export {
  RECALL_WINDOW_MINUTES,
  legalTicketTransitions,
  legalItemTransitions,
  getTicketsFiltersSchema,
  getTicketsResponseSchema,
  getTicketByIdResponseSchema,
  ticketResponseSchema,
  ticketSchema,
  ticketItemSchema,
  rerouteItemSchema,
  KitchenTicketsService,
};
