import {
  uuid,
  varchar,
  text,
  integer,
  timestamp,
  unique,
  uniqueIndex,
  index,
  pgEnum,
  snakeCase,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createSchemaFactory } from "drizzle-orm/zod";
import { user } from "../../../auth-schema";
import { workspaces } from "./workspaces";
import { tables } from "./tables";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

// The order lifecycle (docs/plan/04-orders.md): draft -> open -> in_progress
// -> completed, with cancel reachable from draft/open/in_progress (only
// while nothing fired) and cancelled/completed terminal. `in_progress`
// arrives with the first fired course; `completed` is guarded service-side
// (every check paid or voided, nothing unfired) and driven by Phase 6's
// payment events.
const orderStatuses = [
  "draft",
  "open",
  "in_progress",
  "completed",
  "cancelled",
] as const;

const orderStatusEnum = pgEnum("order_status", orderStatuses);

const orderTypes = ["dine_in", "takeaway", "delivery"] as const;

const orderTypeEnum = pgEnum("order_type", orderTypes);

type Order = typeof orders.$inferSelect;
type InsertOrder = typeof orders.$inferInsert;

// One guest visit as a sellable container. `order_number` is the
// per-workspace human sequence ("#238") — server-allocated through a
// max+1 insert retried on the unique constraint, never client-sent.
// `version` is the optimistic concurrency token: every mutating request
// carries the version it saw and every mutation increments the column.
// The money columns are the server-computed totals snapshot (integer
// minor units), recomputed on every mutation. `public_token` backs the
// unauthenticated status page for guests (scope 44).
const orders = snakeCase.table(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    orderNumber: integer("order_number").notNull(),
    type: orderTypeEnum("type").notNull(),
    status: orderStatusEnum("status").notNull().default("draft"),
    version: integer("version").notNull().default(1),
    tableId: uuid("table_id").references(() => tables.id, {
      onDelete: "set null",
    }),
    customerName: varchar("customer_name", { length: 100 }),
    customerPhone: varchar("customer_phone", { length: 30 }),
    publicToken: uuid("public_token"),
    serverUserId: text("server_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    notes: text("notes"),
    subtotal: integer("subtotal").notNull().default(0),
    taxTotal: integer("tax_total").notNull().default(0),
    discountTotal: integer("discount_total").notNull().default(0),
    serviceTotal: integer("service_total").notNull().default(0),
    total: integer("total").notNull().default(0),
    ...trackChanges,
  },
  (table) => [
    unique("orders_workspace_id_order_number_unique").on(
      table.workspaceId,
      table.orderNumber,
    ),
    uniqueIndex("orders_public_token_unique")
      .on(table.publicToken)
      .where(sql`${table.publicToken} is not null`),
    index("orders_workspace_id_status_idx").on(table.workspaceId, table.status),
    index("orders_workspace_id_table_id_idx").on(
      table.workspaceId,
      table.tableId,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
// The zod factory widens pgEnum columns to string; re-tighten the enums to
// their literal unions so response types match the table type.
const selectOrderSchema = createSelectSchema(orders).extend({
  type: z.enum(orderTypes),
  status: z.enum(orderStatuses),
});
// Everything is service-decided (order number, type/status defaults,
// version, token, totals); the insert schema only documents the shape.
const insertOrderSchema = createInsertSchema(orders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  orderNumber: true,
  status: true,
  version: true,
  publicToken: true,
  serverUserId: true,
  subtotal: true,
  taxTotal: true,
  discountTotal: true,
  serviceTotal: true,
  total: true,
});
const updateOrderSchema = createUpdateSchema(orders).pick({
  customerName: true,
  customerPhone: true,
  notes: true,
});

export type { Order, InsertOrder };
export {
  orderStatuses,
  orderStatusEnum,
  orderTypes,
  orderTypeEnum,
  orders,
  selectOrderSchema,
  insertOrderSchema,
  updateOrderSchema,
};
