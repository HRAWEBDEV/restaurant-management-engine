import {
  boolean,
  index,
  integer,
  numeric,
  snakeCase,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createSchemaFactory } from "drizzle-orm/zod";
import { menuItems } from "./menuItems";
import { itemVariants } from "./itemVariants";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type Recipe = typeof recipes.$inferSelect;
type InsertRecipe = typeof recipes.$inferInsert;

// A recipe version: the bill of materials for a menu item (optionally
// scoped to one variant; null applies to all variants). Editing never
// mutates a version — a new row is inserted with version + 1 and
// `is_current` flips, so historical orders (and Phase 8's COGS) keep
// resolving against the version that was live when they happened.
// `yield_qty` is the portions one batch produces (scope item 63's yield
// factors). The workspace scope rides on the parent menu item. The
// nullable-variant uniques are split into IS NULL / IS NOT NULL pairs
// because Postgres treats NULLs as distinct in plain unique indexes.
const recipes = snakeCase.table(
  "recipes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    menuItemId: uuid("menu_item_id")
      .notNull()
      .references(() => menuItems.id, {
        onDelete: "cascade",
      }),
    variantId: uuid("variant_id").references(() => itemVariants.id, {
      onDelete: "cascade",
    }),
    version: integer("version").notNull(),
    yieldQty: numeric("yield_qty", {
      precision: 14,
      scale: 4,
      mode: "number",
    }).notNull(),
    isCurrent: boolean("is_current").notNull().default(true),
    ...trackChanges,
  },
  (table) => [
    uniqueIndex("recipes_item_version_unique")
      .on(table.menuItemId, table.version)
      .where(sql`${table.variantId} is null`),
    uniqueIndex("recipes_item_variant_version_unique")
      .on(table.menuItemId, table.variantId, table.version)
      .where(sql`${table.variantId} is not null`),
    uniqueIndex("recipes_item_current_unique")
      .on(table.menuItemId)
      .where(sql`${table.isCurrent} = true and ${table.variantId} is null`),
    uniqueIndex("recipes_item_variant_current_unique")
      .on(table.menuItemId, table.variantId)
      .where(
        sql`${table.isCurrent} = true and ${table.variantId} is not null`,
      ),
    index("recipes_menu_item_idx").on(table.menuItemId),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectRecipeSchema = createSelectSchema(recipes);
// Versions are service-constructed (next version, is_current flip); the
// insert schema documents the shape.
const insertRecipeSchema = createInsertSchema(recipes).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  version: true,
  isCurrent: true,
});

export type { Recipe, InsertRecipe };
export {
  recipes,
  selectRecipeSchema,
  insertRecipeSchema,
};
