import {
  integer,
  numeric,
  snakeCase,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { purchaseOrders } from "./purchaseOrders";
import { ingredients } from "./ingredients";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type PurchaseOrderLine = typeof purchaseOrderLines.$inferSelect;
type InsertPurchaseOrderLine = typeof purchaseOrderLines.$inferInsert;

// One ordered ingredient of a purchase order, in the unit it was negotiated
// in (any unit the workspace can convert to the ingredient's base unit).
// `unit_cost` is integer minor units per `unit`; `received_quantity`
// accumulates in the same unit as partial receives land until the order is
// closed. The workspace scope rides on the parent order; the ingredient
// FK restricts, so a referenced ingredient is archived, never deleted.
const purchaseOrderLines = snakeCase.table(
  "purchase_order_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    purchaseOrderId: uuid("purchase_order_id")
      .notNull()
      .references(() => purchaseOrders.id, {
        onDelete: "cascade",
      }),
    ingredientId: uuid("ingredient_id")
      .notNull()
      .references(() => ingredients.id, {
        onDelete: "restrict",
      }),
    quantity: numeric("quantity", {
      precision: 14,
      scale: 4,
      mode: "number",
    }).notNull(),
    unit: varchar("unit", { length: 50 }).notNull(),
    unitCost: integer("unit_cost").notNull(),
    receivedQuantity: numeric("received_quantity", {
      precision: 14,
      scale: 4,
      mode: "number",
    })
      .notNull()
      .default(0),
    ...trackChanges,
  },
  (table) => [
    unique("purchase_order_lines_order_ingredient_unique").on(
      table.purchaseOrderId,
      table.ingredientId,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectPurchaseOrderLineSchema = createSelectSchema(purchaseOrderLines);
// Lines are created with the order and accumulated by the receive flow;
// the insert schema documents the shape for service construction.
const insertPurchaseOrderLineSchema = createInsertSchema(
  purchaseOrderLines,
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  purchaseOrderId: true,
  receivedQuantity: true,
});

export type { PurchaseOrderLine, InsertPurchaseOrderLine };
export {
  purchaseOrderLines,
  selectPurchaseOrderLineSchema,
  insertPurchaseOrderLineSchema,
};
