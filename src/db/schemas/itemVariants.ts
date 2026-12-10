import {
  uuid,
  varchar,
  integer,
  boolean,
  unique,
  uniqueIndex,
  snakeCase,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createSchemaFactory } from "drizzle-orm/zod";
import { menuItems } from "./menuItems";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type ItemVariant = typeof itemVariants.$inferSelect;
type InsertItemVariant = typeof itemVariants.$inferInsert;

// A named variant of a menu item ("Large", "Spicy"). `price_delta` is a
// signed integer in minor units applied additively on top of the item's
// base price at resolution time (negative deltas are legal — the resolved
// price is clamped to >= 0 there, never here). The workspace scope rides
// on the parent menu item; no workspace_id column is needed.
const itemVariants = snakeCase.table(
  "item_variants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    menuItemId: uuid("menu_item_id")
      .notNull()
      .references(() => menuItems.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    priceDelta: integer("price_delta").notNull(),
    // The variant applied when an order names the item without a variant
    // choice; at most one per item (partial unique index below), and an
    // item that has variants never loses its default (service-enforced
    // transitions mirror the tax class default machinery).
    isDefault: boolean("is_default").notNull().default(false),
    position: integer("position").notNull().default(0),
    ...trackChanges,
  },
  (table) => [
    unique("item_variants_menu_item_id_name_unique").on(
      table.menuItemId,
      table.name,
    ),
    uniqueIndex("item_variants_item_default_unique")
      .on(table.menuItemId)
      .where(sql`${table.isDefault} = true`),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectItemVariantSchema = createSelectSchema(itemVariants);
// Business validation (priceDelta is a signed integer; the >= 0 clamp is a
// resolution-time rule) lives in the service schemas, per the tax class
// rate precedent — the generated schemas here only carry types.
const insertItemVariantSchema = createInsertSchema(itemVariants).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  menuItemId: true,
  position: true,
});
const updateItemVariantSchema = createUpdateSchema(itemVariants).pick({
  name: true,
  priceDelta: true,
  isDefault: true,
});

export type { ItemVariant, InsertItemVariant };
export {
  itemVariants,
  selectItemVariantSchema,
  insertItemVariantSchema,
  updateItemVariantSchema,
};
