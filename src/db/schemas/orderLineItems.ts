import {
  uuid,
  varchar,
  text,
  integer,
  index,
  pgEnum,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { user } from "../../../auth-schema";
import { orders } from "./orders";
import { menuItems } from "./menuItems";
import { courses } from "./courses";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

// A line's correction states keep the row: `placed` is the working state,
// `fired` once its course fired, and `voided` / `comped` are the terminal
// corrections (both mandatory-reason, never a delete — sales history and
// loss prevention read the full trail).
const orderLineItemStatuses = ["placed", "fired", "voided", "comped"] as const;

const orderLineItemStatusEnum = pgEnum(
  "order_line_item_status",
  orderLineItemStatuses,
);

type OrderLineItem = typeof orderLineItems.$inferSelect;
type InsertOrderLineItem = typeof orderLineItems.$inferInsert;

// One ordered row ("2x Classic Burger, Large, no onions, seat 3"). The
// snapshots freeze what was sold: `item_name` / `variant_name` copied at
// order time, `unit_price` the fully resolved per-unit price (base +
// variant delta + modifier deltas, clamped >= 0, integer minor units), and
// `tax_rate` the item's tax class rate in basis points — later catalog
// edits never mutate a placed order. The menu item FK restricts so a
// catalog hard-delete is impossible while any order references the item
// (catalog edits are archives).
const orderLineItems = snakeCase.table(
  "order_line_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, {
        onDelete: "cascade",
      }),
    menuItemId: uuid("menu_item_id")
      .notNull()
      .references(() => menuItems.id, {
        onDelete: "restrict",
      }),
    itemName: varchar("item_name", { length: 100 }).notNull(),
    variantName: varchar("variant_name", { length: 100 }),
    unitPrice: integer("unit_price").notNull(),
    taxRate: integer("tax_rate").notNull(),
    quantity: integer("quantity").notNull(),
    status: orderLineItemStatusEnum("status").notNull().default("placed"),
    courseId: uuid("course_id").references(() => courses.id, {
      onDelete: "set null",
    }),
    seatNumber: integer("seat_number"),
    note: text("note"),
    voidedReason: varchar("voided_reason", { length: 255 }),
    compedReason: varchar("comped_reason", { length: 255 }),
    voidedByUserId: text("voided_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    compedByUserId: text("comped_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    ...trackChanges,
  },
  (table) => [
    index("order_line_items_order_id_status_idx").on(
      table.orderId,
      table.status,
    ),
    index("order_line_items_course_id_idx").on(table.courseId),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
// The zod factory widens pgEnum columns to string; re-tighten the status to
// its literal union so response types match the table type.
const selectOrderLineItemSchema = createSelectSchema(orderLineItems).extend({
  status: z.enum(orderLineItemStatuses),
});
// Lines are service-constructed: snapshots and prices are resolved
// server-side from the catalog, never client-sent.
const insertOrderLineItemSchema = createInsertSchema(orderLineItems).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  orderId: true,
  itemName: true,
  variantName: true,
  unitPrice: true,
  taxRate: true,
  status: true,
  voidedReason: true,
  compedReason: true,
  voidedByUserId: true,
  compedByUserId: true,
});

export type { OrderLineItem, InsertOrderLineItem };
export {
  orderLineItemStatuses,
  orderLineItemStatusEnum,
  orderLineItems,
  selectOrderLineItemSchema,
  insertOrderLineItemSchema,
};
