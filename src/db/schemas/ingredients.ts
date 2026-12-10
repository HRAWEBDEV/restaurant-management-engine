import {
  pgEnum,
  uuid,
  varchar,
  integer,
  boolean,
  unique,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { suppliers } from "./suppliers";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

const ingredientBaseUnits = ["gram", "ml", "each"] as const;

const ingredientBaseUnitEnum = pgEnum(
  "ingredient_base_unit",
  ingredientBaseUnits,
);

type Ingredient = typeof ingredients.$inferSelect;
type InsertIngredient = typeof ingredients.$inferInsert;

// A stockable thing the kitchen consumes ("Flour", "Olive Oil"). Every
// quantity on the ledger is normalized to `base_unit` at write time, so the
// on-hand projection is a plain SUM over `stock_movements.quantity`.
// `cost_per_base_unit` is the last known cost in integer minor units; recipe
// lines snapshot it at version creation so historical recipe costs stay
// exact while this column tracks the current price.
const ingredients = snakeCase.table(
  "ingredients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    baseUnit: ingredientBaseUnitEnum("base_unit").notNull(),
    costPerBaseUnit: integer("cost_per_base_unit").notNull().default(0),
    supplierId: uuid("supplier_id").references(() => suppliers.id, {
      onDelete: "set null",
    }),
    isActive: boolean("is_active").notNull().default(true),
    ...trackChanges,
  },
  (table) => [
    unique("ingredients_workspace_id_name_unique").on(
      table.workspaceId,
      table.name,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
// The zod factory widens pgEnum columns to string; re-tighten the base unit
// to its literal union so response types match the table type (and the
// OpenAPI document shows the real enum).
const selectIngredientSchema = createSelectSchema(ingredients).extend({
  baseUnit: z.enum(ingredientBaseUnits),
});
// Business validation (cost >= 0) lives in the service schemas, per the
// tax class rate precedent — the generated schemas here only carry types.
const insertIngredientSchema = createInsertSchema(ingredients).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  isActive: true,
});
const updateIngredientSchema = createUpdateSchema(ingredients).pick({
  name: true,
  baseUnit: true,
  costPerBaseUnit: true,
  supplierId: true,
  isActive: true,
});

export type { Ingredient, InsertIngredient };
export {
  ingredientBaseUnits,
  ingredientBaseUnitEnum,
  ingredients,
  selectIngredientSchema,
  insertIngredientSchema,
  updateIngredientSchema,
};
