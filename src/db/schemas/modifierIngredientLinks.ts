import {
  numeric,
  snakeCase,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { modifiers } from "./modifiers";
import { ingredients } from "./ingredients";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type ModifierIngredientLink = typeof modifierIngredientLinks.$inferSelect;
type InsertModifierIngredientLink =
  typeof modifierIngredientLinks.$inferInsert;

// Modifier selections deplete stock too (scope item 56): one row states
// that picking the modifier consumes `quantity` of an ingredient, in any
// unit the workspace can convert to the ingredient's base unit (validated
// at write time). The full set is replaced through the PUT endpoint. The
// workspace scope rides on both FK rows — the replace validates that
// modifier and ingredients share the workspace.
const modifierIngredientLinks = snakeCase.table(
  "modifier_ingredient_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    modifierId: uuid("modifier_id")
      .notNull()
      .references(() => modifiers.id, {
        onDelete: "cascade",
      }),
    ingredientId: uuid("ingredient_id")
      .notNull()
      .references(() => ingredients.id, {
        onDelete: "cascade",
      }),
    quantity: numeric("quantity", {
      precision: 14,
      scale: 4,
      mode: "number",
    }).notNull(),
    unit: varchar("unit", { length: 50 }).notNull(),
    ...trackChanges,
  },
  (table) => [
    unique("modifier_ingredient_links_modifier_ingredient_unique").on(
      table.modifierId,
      table.ingredientId,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectModifierIngredientLinkSchema = createSelectSchema(
  modifierIngredientLinks,
);
// Rows are service-constructed through the replace endpoint; the insert
// schema documents the shape.
const insertModifierIngredientLinkSchema = createInsertSchema(
  modifierIngredientLinks,
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  modifierId: true,
});

export type { ModifierIngredientLink, InsertModifierIngredientLink };
export {
  modifierIngredientLinks,
  selectModifierIngredientLinkSchema,
  insertModifierIngredientLinkSchema,
};
