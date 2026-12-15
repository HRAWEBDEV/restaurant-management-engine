import {
  uuid,
  timestamp,
  index,
  pgEnum,
  snakeCase,
  unique,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { user } from "../../../auth-schema";
import { kitchenTickets } from "./kitchenTickets";
import { orderLineItems } from "./orderLineItems";
import { kitchenStations } from "./kitchenStations";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

// The per-item work units: queued -> preparing (started_at) -> ready
// (bumped_at); voided mirrors a Phase 4 line void (the kitchen never cooks a
// cancelled burger). State changes append `ticket_item_transitions` rows.
const kitchenTicketItemStates = [
  "queued",
  "preparing",
  "ready",
  "voided",
] as const;

const kitchenTicketItemStateEnum = pgEnum(
  "kitchen_ticket_item_state",
  kitchenTicketItemStates,
);

type KitchenTicketItem = typeof kitchenTicketItems.$inferSelect;
type InsertKitchenTicketItem = typeof kitchenTicketItems.$inferInsert;

// One ordered row mirrored onto one ticket. Routing rule (docs/plan/
// 05-kitchen.md): the menu item's `station_id` from Phase 1; a null station
// routes to the default station (first by position) or the auto-created
// "Expo" catch-all. `started_at` / `bumped_at` are the prep timers —
// elapsed time while preparing, bump time for the Phase 8 speed report.
//
// `line_item_id` is unique: a fired line cooks once, on exactly one ticket.
// The uniqueness is also the generation guard — a line another course's
// ticket already claimed ("fire with the next course" sweeps) is skipped,
// so courseless lines never double onto two stations' tickets.
const kitchenTicketItems = snakeCase.table(
  "kitchen_ticket_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => kitchenTickets.id, {
        onDelete: "cascade",
      }),
    lineItemId: uuid("line_item_id")
      .notNull()
      .references(() => orderLineItems.id, {
        onDelete: "cascade",
      }),
    stationId: uuid("station_id").references(() => kitchenStations.id, {
      onDelete: "set null",
    }),
    state: kitchenTicketItemStateEnum("state").notNull().default("queued"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    bumpedAt: timestamp("bumped_at", { withTimezone: true }),
    ...trackChanges,
  },
  (table) => [
    unique("kitchen_ticket_items_line_item_unique").on(table.lineItemId),
    index("kitchen_ticket_items_ticket_id_state_idx").on(
      table.ticketId,
      table.state,
    ),
  ],
);

const { createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
// The zod factory widens pgEnum columns to string; re-tighten the state to
// its literal union so response types match the table type.
const selectKitchenTicketItemSchema =
  createSelectSchema(kitchenTicketItems).extend({
    state: z.enum(kitchenTicketItemStates),
  });

type KitchenTicketItemStateType = (typeof kitchenTicketItemStates)[number];

export type {
  KitchenTicketItem,
  InsertKitchenTicketItem,
  KitchenTicketItemStateType,
};
export {
  kitchenTicketItems,
  kitchenTicketItemStates,
  kitchenTicketItemStateEnum,
  selectKitchenTicketItemSchema,
};
