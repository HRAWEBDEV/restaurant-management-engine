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
import { tables, tableStateEnum } from "./tables";
import { z } from "@hono/zod-openapi";

type TableStateHistory = typeof tableStateHistory.$inferSelect;
type InsertTableStateHistory = typeof tableStateHistory.$inferInsert;

// Append-only per-transition record behind the table state machine — the
// source Phase 8 reads for turn-time reporting (scope item 25). No
// trackChanges (no updated_at); rows are never updated. `from_state` is
// null for the creation row (a table starts free). `order_id` stays a plain
// uuid until Phase 4 lands the orders table, where the FK is added.
const tableStateHistory = snakeCase.table(
  "table_state_history",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tableId: uuid("table_id")
      .notNull()
      .references(() => tables.id, {
        onDelete: "cascade",
      }),
    fromState: tableStateEnum("from_state"),
    toState: tableStateEnum("to_state").notNull(),
    reason: text("reason"),
    actorUserId: text("actor_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    orderId: uuid("order_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("table_state_history_table_id_created_at_idx").on(
      table.tableId,
      table.createdAt,
    ),
  ],
);

const { createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectTableStateHistorySchema = createSelectSchema(tableStateHistory);

export type { TableStateHistory, InsertTableStateHistory };
export { tableStateHistory, selectTableStateHistorySchema };
