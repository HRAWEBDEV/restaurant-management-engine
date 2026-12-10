import { uuid, integer, unique, snakeCase } from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { menuItems } from "./menuItems";
import { modifierGroups } from "./modifierGroups";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type ItemModifierGroup = typeof itemModifierGroups.$inferSelect;
type InsertItemModifierGroup = typeof itemModifierGroups.$inferInsert;

// The attachment edge: which modifier groups apply to which menu item, in
// display order. One group definition is reusable across many items; one
// item may attach many groups. The workspace scope rides on both FK rows —
// attach validates that item and group share the workspace.
const itemModifierGroups = snakeCase.table(
  "item_modifier_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    menuItemId: uuid("menu_item_id")
      .notNull()
      .references(() => menuItems.id, {
        onDelete: "cascade",
      }),
    modifierGroupId: uuid("modifier_group_id")
      .notNull()
      .references(() => modifierGroups.id, {
        onDelete: "cascade",
      }),
    position: integer("position").notNull().default(0),
    ...trackChanges,
  },
  (table) => [
    unique("item_modifier_groups_item_group_unique").on(
      table.menuItemId,
      table.modifierGroupId,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectItemModifierGroupSchema = createSelectSchema(itemModifierGroups);
// Rows are created through the attach endpoint only, with the ids from the
// path/body; nothing is client-writable beyond that.
const insertItemModifierGroupSchema = createInsertSchema(
  itemModifierGroups,
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  menuItemId: true,
  modifierGroupId: true,
  position: true,
});

export type { ItemModifierGroup, InsertItemModifierGroup };
export {
  itemModifierGroups,
  selectItemModifierGroupSchema,
  insertItemModifierGroupSchema,
};
