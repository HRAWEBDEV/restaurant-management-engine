import {
  numeric,
  snakeCase,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { ingredients } from "./ingredients";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type ParLevel = typeof parLevels.$inferSelect;
type InsertParLevel = typeof parLevels.$inferInsert;

// Per-ingredient stock targets: `par_quantity` is what the shelf should
// hold after a full restock, `reorder_threshold` is the on-hand level at
// or below which the ingredient shows up in the below-par report. Pure
// config rows — the cascade drops them with their ingredient.
const parLevels = snakeCase.table(
  "par_levels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    ingredientId: uuid("ingredient_id")
      .notNull()
      .references(() => ingredients.id, {
        onDelete: "cascade",
      }),
    parQuantity: numeric("par_quantity", {
      precision: 14,
      scale: 4,
      mode: "number",
    }).notNull(),
    reorderThreshold: numeric("reorder_threshold", {
      precision: 14,
      scale: 4,
      mode: "number",
    }).notNull(),
    ...trackChanges,
  },
  (table) => [
    unique("par_levels_workspace_ingredient_unique").on(
      table.workspaceId,
      table.ingredientId,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectParLevelSchema = createSelectSchema(parLevels);
// Business validation (quantities >= 0) lives in the service schemas; the
// insert schema documents the shape.
const insertParLevelSchema = createInsertSchema(parLevels).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
});

export type { ParLevel, InsertParLevel };
export {
  parLevels,
  selectParLevelSchema,
  insertParLevelSchema,
};
