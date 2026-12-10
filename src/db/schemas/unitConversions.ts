import {
  uuid,
  varchar,
  numeric,
  unique,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type UnitConversion = typeof unitConversions.$inferSelect;
type InsertUnitConversion = typeof unitConversions.$inferInsert;

// Explicit unit math, nothing implicit: one row states that 1 `from_unit`
// equals `factor` `to_unit` (e.g. kg -> gram, factor 1000). The ledger
// normalizes quantities through these rows at write time, exact direction
// only — the inverse of a declared row is never assumed.
const unitConversions = snakeCase.table(
  "unit_conversions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    fromUnit: varchar("from_unit", { length: 50 }).notNull(),
    toUnit: varchar("to_unit", { length: 50 }).notNull(),
    factor: numeric("factor", { precision: 18, scale: 8, mode: "number" })
      .notNull()
      // Stored per-unit multiplier, always > 0 (service-validated).
      .default(1),
    ...trackChanges,
  },
  (table) => [
    unique("unit_conversions_workspace_from_to_unique").on(
      table.workspaceId,
      table.fromUnit,
      table.toUnit,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectUnitConversionSchema = createSelectSchema(unitConversions);
// Business validation (factor > 0, from_unit !== to_unit) lives in the
// service schemas — the generated schemas here only carry types.
const insertUnitConversionSchema = createInsertSchema(unitConversions).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
});
const updateUnitConversionSchema = createUpdateSchema(
  unitConversions,
).pick({
  factor: true,
});

export type { UnitConversion, InsertUnitConversion };
export {
  unitConversions,
  selectUnitConversionSchema,
  insertUnitConversionSchema,
  updateUnitConversionSchema,
};
