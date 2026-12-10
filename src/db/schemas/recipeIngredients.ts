import {
  integer,
  numeric,
  snakeCase,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { recipes } from "./recipes";
import { ingredients } from "./ingredients";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type RecipeIngredient = typeof recipeIngredients.$inferSelect;
type InsertRecipeIngredient = typeof recipeIngredients.$inferInsert;

// One BOM line of a recipe version: how much of an ingredient one batch
// consumes, in any unit the workspace can convert to the ingredient's base
// unit (validated at version creation). `waste_percent` is prep loss
// (0-100). `cost_per_base_unit` snapshots the ingredient's cost at version
// creation in integer minor units, so a version's recipe cost stays exact
// even after prices move. Versions are immutable — lines are only inserted
// with their version. The ingredient FK restricts, so a referenced
// ingredient is archived, never deleted.
const recipeIngredients = snakeCase.table(
  "recipe_ingredients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    recipeId: uuid("recipe_id")
      .notNull()
      .references(() => recipes.id, {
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
    wastePercent: integer("waste_percent").notNull().default(0),
    costPerBaseUnit: integer("cost_per_base_unit").notNull(),
    ...trackChanges,
  },
  (table) => [
    unique("recipe_ingredients_recipe_ingredient_unique").on(
      table.recipeId,
      table.ingredientId,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectRecipeIngredientSchema = createSelectSchema(recipeIngredients);
// Lines are service-constructed with their version (cost snapshot taken at
// write time); the insert schema documents the shape.
const insertRecipeIngredientSchema = createInsertSchema(
  recipeIngredients,
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  recipeId: true,
  costPerBaseUnit: true,
});

export type { RecipeIngredient, InsertRecipeIngredient };
export {
  recipeIngredients,
  selectRecipeIngredientSchema,
  insertRecipeIngredientSchema,
};
