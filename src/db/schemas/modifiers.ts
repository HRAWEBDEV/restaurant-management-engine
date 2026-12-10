import {
  uuid,
  varchar,
  integer,
  boolean,
  unique,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { modifierGroups } from "./modifierGroups";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type Modifier = typeof modifiers.$inferSelect;
type InsertModifier = typeof modifiers.$inferInsert;

// One selectable option inside a modifier group ("Extra Cheese", "No
// Onions") with a signed price delta in minor units applied additively at
// resolution time (negative deltas are legal). The workspace scope rides on
// the parent group; archived modifiers stay referenceable by future orders.
const modifiers = snakeCase.table(
  "modifiers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    modifierGroupId: uuid("modifier_group_id")
      .notNull()
      .references(() => modifierGroups.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    priceDelta: integer("price_delta").notNull(),
    position: integer("position").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    ...trackChanges,
  },
  (table) => [
    unique("modifiers_group_id_name_unique").on(
      table.modifierGroupId,
      table.name,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectModifierSchema = createSelectSchema(modifiers);
// Business validation (priceDelta is a signed integer; min/max clamp is a
// resolution-time rule) lives in the service schemas.
const insertModifierSchema = createInsertSchema(modifiers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  modifierGroupId: true,
  position: true,
});
const updateModifierSchema = createUpdateSchema(modifiers).pick({
  name: true,
  priceDelta: true,
  isActive: true,
});

export type { Modifier, InsertModifier };
export {
  modifiers,
  selectModifierSchema,
  insertModifierSchema,
  updateModifierSchema,
};
