import {
  uuid,
  timestamp,
  unique,
  index,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { checks } from "./checks";
import { orderLineItems } from "./orderLineItems";
import { z } from "@hono/zod-openapi";

type CheckLineItem = typeof checkLineItems.$inferSelect;
type InsertCheckLineItem = typeof checkLineItems.$inferInsert;

// The assignment edge between line items and checks — the pointer a
// split/merge/transfer actually moves. One check per line (unique), so a
// line lives on exactly one check at a time and its movement history reads
// from `added_at`. Every line starts on the order's default check.
const checkLineItems = snakeCase.table(
  "check_line_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    checkId: uuid("check_id")
      .notNull()
      .references(() => checks.id, {
        onDelete: "cascade",
      }),
    lineItemId: uuid("line_item_id")
      .notNull()
      .references(() => orderLineItems.id, {
        onDelete: "cascade",
      }),
    addedAt: timestamp("added_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("check_line_items_line_item_unique").on(table.lineItemId),
    index("check_line_items_check_id_idx").on(table.checkId),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectCheckLineItemSchema = createSelectSchema(checkLineItems);
// Rows are created through the check endpoints only; nothing is
// client-writable beyond the move requests.
const insertCheckLineItemSchema = createInsertSchema(checkLineItems).omit({
  id: true,
  addedAt: true,
});

export type { CheckLineItem, InsertCheckLineItem };
export {
  checkLineItems,
  selectCheckLineItemSchema,
  insertCheckLineItemSchema,
};
