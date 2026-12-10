import {
  numeric,
  snakeCase,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { stockCounts } from "./stockCounts";
import { ingredients } from "./ingredients";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type StockCountLine = typeof stockCountLines.$inferSelect;
type InsertStockCountLine = typeof stockCountLines.$inferInsert;

// One counted line of a stock count: the physically observed quantity in
// the unit it was counted in (converted to the ingredient's base unit at
// completion, when the variance movement is written). The ingredient FK
// restricts, so a referenced ingredient is archived, never deleted.
const stockCountLines = snakeCase.table(
  "stock_count_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    stockCountId: uuid("stock_count_id")
      .notNull()
      .references(() => stockCounts.id, {
        onDelete: "cascade",
      }),
    ingredientId: uuid("ingredient_id")
      .notNull()
      .references(() => ingredients.id, {
        onDelete: "restrict",
      }),
    countedQuantity: numeric("counted_quantity", {
      precision: 14,
      scale: 4,
      mode: "number",
    }).notNull(),
    unit: varchar("unit", { length: 50 }).notNull(),
    ...trackChanges,
  },
  (table) => [
    unique("stock_count_lines_count_ingredient_unique").on(
      table.stockCountId,
      table.ingredientId,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectStockCountLineSchema = createSelectSchema(stockCountLines);
// Lines are stored by the completion flow; the insert schema documents the
// shape.
const insertStockCountLineSchema = createInsertSchema(stockCountLines).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  stockCountId: true,
});

export type { StockCountLine, InsertStockCountLine };
export {
  stockCountLines,
  selectStockCountLineSchema,
  insertStockCountLineSchema,
};
