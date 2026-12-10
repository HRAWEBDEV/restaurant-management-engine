import {
  uuid,
  varchar,
  text,
  integer,
  boolean,
  timestamp,
  index,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { catalogCategories } from "./catalogCategories";
import { taxClasses } from "./taxClasses";
import { kitchenStations } from "./kitchenStations";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type MenuItem = typeof menuItems.$inferSelect;
type InsertMenuItem = typeof menuItems.$inferInsert;

// The sellable unit of the catalog. `base_price` is integer minor units
// (never decimals); variants and modifiers apply signed deltas on top at
// resolution time (Phase 1 later units). `tax_class_id` null means the
// workspace's default tax class applies. `station_id` routes fired items to
// a kitchen station in Phase 5. The 86 (sold out) switch is
// `is_sold_out` with an optional auto-expiry `sold_out_until`.
const menuItems = snakeCase.table(
  "menu_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    categoryId: uuid("category_id").references(() => catalogCategories.id, {
      onDelete: "set null",
    }),
    name: varchar("name", { length: 100 }).notNull(),
    description: text("description"),
    image: text("image"),
    basePrice: integer("base_price").notNull(),
    taxClassId: uuid("tax_class_id").references(() => taxClasses.id, {
      onDelete: "set null",
    }),
    stationId: uuid("station_id").references(() => kitchenStations.id, {
      onDelete: "set null",
    }),
    isActive: boolean("is_active").notNull().default(true),
    isSoldOut: boolean("is_sold_out").notNull().default(false),
    soldOutUntil: timestamp("sold_out_until", { withTimezone: true }),
    position: integer("position").notNull().default(0),
    ...trackChanges,
  },
  (table) => [
    // The workspace's item listing, position first. Item names are not
    // unique per workspace — two categories may sell distinguishable items
    // under the same display name; clients address items by id.
    index("menu_items_workspace_id_position_idx").on(
      table.workspaceId,
      table.position,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectMenuItemSchema = createSelectSchema(menuItems);
// Business validation (base price >= 0) lives in the service schemas, per the
// tax class rate precedent — the generated schemas here only carry types.
const insertMenuItemSchema = createInsertSchema(menuItems).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  image: true,
  isActive: true,
  isSoldOut: true,
  soldOutUntil: true,
  position: true,
});
const updateMenuItemSchema = createUpdateSchema(menuItems).pick({
  name: true,
  description: true,
  basePrice: true,
  categoryId: true,
  taxClassId: true,
  stationId: true,
  isActive: true,
});

export type { MenuItem, InsertMenuItem };
export {
  menuItems,
  selectMenuItemSchema,
  insertMenuItemSchema,
  updateMenuItemSchema,
};
