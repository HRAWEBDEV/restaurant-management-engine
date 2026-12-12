import {
  uuid,
  varchar,
  integer,
  unique,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { orderLineItems } from "./orderLineItems";
import { modifiers } from "./modifiers";
import { z } from "@hono/zod-openapi";

type OrderLineItemModifier = typeof orderLineItemModifiers.$inferSelect;
type InsertOrderLineItemModifier = typeof orderLineItemModifiers.$inferInsert;

// The modifier selections on a line, frozen at order time: `name` and
// `price_delta` are copied from the catalog modifier — a later price change
// on "Extra Cheese" never rewrites history. The price deltas are already
// folded into the line's `unit_price` snapshot; these rows exist for the
// kitchen ticket (Phase 5) and the depletion path (Phase 2's modifier
// links). The modifier FK restricts: archived modifiers stay referenceable
// by past orders, so a hard delete is refused while referenced.
const orderLineItemModifiers = snakeCase.table(
  "order_line_item_modifiers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    lineItemId: uuid("line_item_id")
      .notNull()
      .references(() => orderLineItems.id, {
        onDelete: "cascade",
      }),
    modifierId: uuid("modifier_id")
      .notNull()
      .references(() => modifiers.id, {
        onDelete: "restrict",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    priceDelta: integer("price_delta").notNull(),
  },
  (table) => [
    unique("order_line_item_modifiers_line_modifier_unique").on(
      table.lineItemId,
      table.modifierId,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectOrderLineItemModifierSchema = createSelectSchema(
  orderLineItemModifiers,
);
// Rows are service-constructed from catalog snapshots; nothing is
// client-writable beyond the modifier selections.
const insertOrderLineItemModifierSchema = createInsertSchema(
  orderLineItemModifiers,
).omit({
  id: true,
  lineItemId: true,
  name: true,
  priceDelta: true,
});

export type { OrderLineItemModifier, InsertOrderLineItemModifier };
export {
  orderLineItemModifiers,
  selectOrderLineItemModifierSchema,
  insertOrderLineItemModifierSchema,
};
