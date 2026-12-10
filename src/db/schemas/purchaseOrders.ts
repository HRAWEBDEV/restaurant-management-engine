import {
  index,
  pgEnum,
  snakeCase,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { suppliers } from "./suppliers";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

const purchaseOrderStatuses = [
  "draft",
  "sent",
  "received",
  "closed",
  "cancelled",
] as const;

const purchaseOrderStatusEnum = pgEnum(
  "purchase_order_status",
  purchaseOrderStatuses,
);

type PurchaseOrder = typeof purchaseOrders.$inferSelect;
type InsertPurchaseOrder = typeof purchaseOrders.$inferInsert;

// A supplier order. Lifecycle: draft -> sent -> received -> closed, with
// cancelled reachable from draft/sent. Receiving writes one receipt
// movement per line (partial receives allowed until closed) through
// InventoryMovementsService.
const purchaseOrders = snakeCase.table(
  "purchase_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    // Restrict, not cascade: purchase orders are financial history; a
    // supplier row must never disappear out from under them.
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id, {
        onDelete: "restrict",
      }),
    status: purchaseOrderStatusEnum("status").notNull().default("draft"),
    expectedAt: timestamp("expected_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    reference: varchar("reference", { length: 100 }),
    ...trackChanges,
  },
  (table) => [
    index("purchase_orders_workspace_created_at_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
// The zod factory widens pgEnum columns to string; re-tighten the status to
// its literal union so response types match the table type.
const selectPurchaseOrderSchema = createSelectSchema(purchaseOrders).extend({
  status: z.enum(purchaseOrderStatuses),
});
const insertPurchaseOrderSchema = createInsertSchema(purchaseOrders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  status: true,
  receivedAt: true,
});

export type { PurchaseOrder, InsertPurchaseOrder };
export {
  purchaseOrderStatuses,
  purchaseOrderStatusEnum,
  purchaseOrders,
  selectPurchaseOrderSchema,
  insertPurchaseOrderSchema,
};
