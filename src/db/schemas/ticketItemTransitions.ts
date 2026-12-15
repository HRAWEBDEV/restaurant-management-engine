import {
  uuid,
  text,
  timestamp,
  index,
  pgEnum,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { user } from "../../../auth-schema";
import {
  kitchenTicketItemStateEnum,
  kitchenTicketItemStates,
  kitchenTicketItems,
} from "./kitchenTicketItems";
import { z } from "@hono/zod-openapi";

type TicketItemTransition = typeof ticketItemTransitions.$inferSelect;
type InsertTicketItemTransition = typeof ticketItemTransitions.$inferInsert;

// Append-only per-transition record behind the ticket item flow — the
// kitchen's `table_state_history` and the timing ledger Phase 8's prep-speed
// report subtracts over (scope item 52). No trackChanges (no updated_at);
// rows are never updated. `from_state` is null for the creation row (an item
// starts queued). A reroute writes a row with equal from/to states and the
// destination station named in `reason`.
const ticketItemTransitions = snakeCase.table(
  "ticket_item_transitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ticketItemId: uuid("ticket_item_id")
      .notNull()
      .references(() => kitchenTicketItems.id, {
        onDelete: "cascade",
      }),
    fromState: kitchenTicketItemStateEnum("from_state"),
    toState: kitchenTicketItemStateEnum("to_state").notNull(),
    reason: text("reason"),
    actorUserId: text("actor_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("ticket_item_transitions_item_id_created_at_idx").on(
      table.ticketItemId,
      table.createdAt,
    ),
  ],
);

const { createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
// The zod factory widens pgEnum columns to string; re-tighten the states to
// their literal union so response types match the table type.
const selectTicketItemTransitionSchema =
  createSelectSchema(ticketItemTransitions).extend({
    fromState: z.enum(kitchenTicketItemStates).nullable(),
    toState: z.enum(kitchenTicketItemStates),
  });

type KitchenTicketItemStateType = (typeof kitchenTicketItemStates)[number];

export type {
  TicketItemTransition,
  InsertTicketItemTransition,
  KitchenTicketItemStateType,
};
export {
  ticketItemTransitions,
  selectTicketItemTransitionSchema,
};
