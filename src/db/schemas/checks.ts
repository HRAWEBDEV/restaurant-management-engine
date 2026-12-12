import {
  uuid,
  varchar,
  integer,
  unique,
  index,
  pgEnum,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { orders } from "./orders";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

// `paid` is the settlement flip Phase 6's payment events drive; `voided`
// covers both abandoned checks and checks folded away by a merge (an empty
// folded check counts as settled for the completion guard). `open` is the
// working state.
const checkStatuses = ["open", "paid", "voided"] as const;

const checkStatusEnum = pgEnum("check_status", checkStatuses);

type Check = typeof checks.$inferSelect;
type InsertCheck = typeof checks.$inferInsert;

// The money-facing half of the order: what gets presented and paid. An
// order starts with one default check; splits create more. The totals
// snapshot recomputes as line items move in and out, from the lines
// assigned through `check_line_items` plus this check's own discounts.
// Order-level discounts stay on the order snapshot (documented in
// docs/plan/04-orders.md); per-check settlement math is Phase 6's.
const checks = snakeCase.table(
  "checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    status: checkStatusEnum("status").notNull().default("open"),
    subtotal: integer("subtotal").notNull().default(0),
    taxTotal: integer("tax_total").notNull().default(0),
    discountTotal: integer("discount_total").notNull().default(0),
    serviceTotal: integer("service_total").notNull().default(0),
    total: integer("total").notNull().default(0),
    ...trackChanges,
  },
  (table) => [
    unique("checks_order_id_name_unique").on(table.orderId, table.name),
    index("checks_order_id_idx").on(table.orderId),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
// The zod factory widens pgEnum columns to string; re-tighten the status to
// its literal union so response types match the table type.
const selectCheckSchema = createSelectSchema(checks).extend({
  status: z.enum(checkStatuses),
});
// Checks are service-constructed (name uniqueness, status, totals are
// server-managed); the insert schema only documents the shape.
const insertCheckSchema = createInsertSchema(checks).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  orderId: true,
  status: true,
  subtotal: true,
  taxTotal: true,
  discountTotal: true,
  serviceTotal: true,
  total: true,
});
const updateCheckSchema = createUpdateSchema(checks).pick({
  name: true,
});

export type { Check, InsertCheck };
export {
  checkStatuses,
  checkStatusEnum,
  checks,
  selectCheckSchema,
  insertCheckSchema,
  updateCheckSchema,
};
