import {
  uuid,
  bigint,
  index,
  pgEnum,
  snakeCase,
  unique,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { orders } from "./orders";
import { courses } from "./courses";
import { tables } from "./tables";
import { kitchenStations } from "./kitchenStations";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

// The ticket lifecycle (docs/plan/05-kitchen.md): queued appears on the KDS,
// preparing is the cook's start, ready is the all-items-bumped state, served
// is the expo's terminal bump ("out the door"), and recalled reopens a
// recently served ticket within the recall window.
const kitchenTicketStates = [
  "queued",
  "preparing",
  "ready",
  "served",
  "recalled",
] as const;

const kitchenTicketStateEnum = pgEnum(
  "kitchen_ticket_state",
  kitchenTicketStates,
);

type KitchenTicket = typeof kitchenTickets.$inferSelect;
type InsertKitchenTicket = typeof kitchenTickets.$inferInsert;

// The kitchen-facing projection of one fired course for one station:
// "Table 12 — grill: 2 burgers". Created only by the kitchen event
// subscriber (docs/plan/05-kitchen.md), never by a route.
//
// `source_event_id` is the committing `order.course.fired` event's `seq`
// (the domain event's identity) and, together with the workspace and the
// routed station, the dedupe key: a replayed event insert-collides instead
// of duplicating tickets — event replays are safe by construction.
//
// `station_id` is the station the ticket was routed to; deleting the station
// keeps the ticket history with the routing nulled. `table_id` is the
// denormalized "T12" chit label (cooks think in tables, not order ids).
const kitchenTickets = snakeCase.table(
  "kitchen_tickets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, {
        onDelete: "cascade",
      }),
    // Null for orders that fired their courseless lines without a course.
    courseId: uuid("course_id").references(() => courses.id, {
      onDelete: "cascade",
    }),
    tableId: uuid("table_id").references(() => tables.id, {
      onDelete: "set null",
    }),
    stationId: uuid("station_id").references(() => kitchenStations.id, {
      onDelete: "set null",
    }),
    state: kitchenTicketStateEnum("state").notNull().default("queued"),
    sourceEventId: bigint("source_event_id", { mode: "number" }).notNull(),
    ...trackChanges,
  },
  (table) => [
    unique("kitchen_tickets_workspace_source_event_station_unique").on(
      table.workspaceId,
      table.sourceEventId,
      table.stationId,
    ),
    index("kitchen_tickets_workspace_state_created_at_idx").on(
      table.workspaceId,
      table.state,
      table.createdAt,
    ),
    index("kitchen_tickets_workspace_order_id_idx").on(
      table.workspaceId,
      table.orderId,
    ),
  ],
);

type KitchenTicketStateType = (typeof kitchenTicketStates)[number];

const { createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
// The zod factory widens pgEnum columns to string; re-tighten the state to
// its literal union so response types match the table type.
const selectKitchenTicketSchema = createSelectSchema(kitchenTickets).extend({
  state: z.enum(kitchenTicketStates),
});

export type { KitchenTicket, InsertKitchenTicket, KitchenTicketStateType };
export {
  kitchenTickets,
  kitchenTicketStates,
  kitchenTicketStateEnum,
  selectKitchenTicketSchema,
};
