import {
  uuid,
  varchar,
  text,
  integer,
  check,
  index,
  pgEnum,
  snakeCase,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createSchemaFactory } from "drizzle-orm/zod";
import { user } from "../../../auth-schema";
import { orders } from "./orders";
import { checks } from "./checks";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

// `percent` values are basis points (1000 = 10%); `amount` values are minor
// units. Discounts are the classic employee-theft vector, so they are
// permission-gated, reason-mandatory, approver-attributed, and capped at
// the scope's subtotal (never negative) — all enforced service-side.
const orderDiscountTypes = ["percent", "amount"] as const;

const orderDiscountTypeEnum = pgEnum("order_discount_type", orderDiscountTypes);

type OrderDiscount = typeof orderDiscounts.$inferSelect;
type InsertOrderDiscount = typeof orderDiscounts.$inferInsert;

// A price reduction on the whole order or a single check — exactly one
// scope required (the check constraint below makes it impossible to store
// an unscoped or double-scoped discount). Discounts never delete; they are
// append-only pricing history.
const orderDiscounts = snakeCase.table(
  "order_discounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id").references(() => orders.id, {
      onDelete: "cascade",
    }),
    checkId: uuid("check_id").references(() => checks.id, {
      onDelete: "cascade",
    }),
    type: orderDiscountTypeEnum("type").notNull(),
    value: integer("value").notNull(),
    reason: varchar("reason", { length: 255 }).notNull(),
    approvedByUserId: text("approved_by_user_id")
      .notNull()
      .references(() => user.id, {
        onDelete: "restrict",
      }),
    ...trackChanges,
  },
  (table) => [
    check(
      "order_discounts_one_scope",
      sql`(${table.orderId} is not null and ${table.checkId} is null) or (${table.orderId} is null and ${table.checkId} is not null)`,
    ),
    index("order_discounts_order_id_idx").on(table.orderId),
    index("order_discounts_check_id_idx").on(table.checkId),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
// The zod factory widens pgEnum columns to string; re-tighten the type to
// its literal union so response types match the table type.
const selectOrderDiscountSchema = createSelectSchema(orderDiscounts).extend({
  type: z.enum(orderDiscountTypes),
});
// Discounts are service-constructed (scope, approver); the insert schema
// only documents the shape.
const insertOrderDiscountSchema = createInsertSchema(orderDiscounts).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  approvedByUserId: true,
});

export type { OrderDiscount, InsertOrderDiscount };
export {
  orderDiscountTypes,
  orderDiscountTypeEnum,
  orderDiscounts,
  selectOrderDiscountSchema,
  insertOrderDiscountSchema,
};
