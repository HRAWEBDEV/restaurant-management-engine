import {
  uuid,
  varchar,
  integer,
  boolean,
  unique,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type ModifierGroup = typeof modifierGroups.$inferSelect;
type InsertModifierGroup = typeof modifierGroups.$inferInsert;

// A named set of order choices with selection rules ("Toppings: pick up to
// 5"). The group definition is workspace-local and reusable across many
// items through item_modifier_groups; nested sub-choices hang off it
// through modifier_group_nesting. `is_required` is derived
// (min_selects > 0), never stored.
const modifierGroups = snakeCase.table(
  "modifier_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    // Selection rules: at least / at most this many modifiers. max null =
    // unlimited. min > max is rejected by the service (409).
    minSelects: integer("min_selects").notNull().default(0),
    maxSelects: integer("max_selects"),
    // Archived groups stay attached to their items (rows stay
    // referenceable); the composite menu read skips inactive groups.
    isActive: boolean("is_active").notNull().default(true),
    ...trackChanges,
  },
  (table) => [
    unique("modifier_groups_workspace_id_name_unique").on(
      table.workspaceId,
      table.name,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectModifierGroupSchema = createSelectSchema(modifierGroups);
// Business validation (min_selects >= 0, max >= min) lives in the service
// schemas — the generated schemas here only carry types.
const insertModifierGroupSchema = createInsertSchema(modifierGroups).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  isActive: true,
});
const updateModifierGroupSchema = createUpdateSchema(modifierGroups).pick({
  name: true,
  minSelects: true,
  maxSelects: true,
  isActive: true,
});

export type { ModifierGroup, InsertModifierGroup };
export {
  modifierGroups,
  selectModifierGroupSchema,
  insertModifierGroupSchema,
  updateModifierGroupSchema,
};
