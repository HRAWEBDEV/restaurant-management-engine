import { uuid, integer, unique, snakeCase } from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { modifierGroups } from "./modifierGroups";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type ModifierGroupNesting = typeof modifierGroupNesting.$inferSelect;
type InsertModifierGroupNesting = typeof modifierGroupNesting.$inferInsert;

// The nesting edge: a group whose selection reveals sub-choices (pick
// "Combo meal" -> a nested "Drink choice" group appears). Chains are capped
// at three groups (service-enforced) and cycles/self-nesting are rejected
// on write. The workspace scope rides on both FK rows.
const modifierGroupNesting = snakeCase.table(
  "modifier_group_nesting",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    parentGroupId: uuid("parent_group_id")
      .notNull()
      .references(() => modifierGroups.id, {
        onDelete: "cascade",
      }),
    childGroupId: uuid("child_group_id")
      .notNull()
      .references(() => modifierGroups.id, {
        onDelete: "cascade",
      }),
    position: integer("position").notNull().default(0),
    ...trackChanges,
  },
  (table) => [
    unique("modifier_group_nesting_parent_child_unique").on(
      table.parentGroupId,
      table.childGroupId,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectModifierGroupNestingSchema = createSelectSchema(
  modifierGroupNesting,
);
// Rows are created through the children endpoint only, with the ids from
// the path/body; nothing is client-writable beyond that.
const insertModifierGroupNestingSchema = createInsertSchema(
  modifierGroupNesting,
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  parentGroupId: true,
  childGroupId: true,
  position: true,
});

export type { ModifierGroupNesting, InsertModifierGroupNesting };
export {
  modifierGroupNesting,
  selectModifierGroupNestingSchema,
  insertModifierGroupNestingSchema,
};
