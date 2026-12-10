import {
  uuid,
  varchar,
  integer,
  boolean,
  unique,
  index,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type Section = typeof sections.$inferSelect;
type InsertSection = typeof sections.$inferInsert;

// A named dining-room section ("Patio", "Main Hall") that groups tables for
// the floor grid. Deletion is an archive (`is_active = false`): the tables
// keep their assignment and history must stay readable.
const sections = snakeCase.table(
  "sections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    position: integer("position").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    ...trackChanges,
  },
  (table) => [
    unique("sections_workspace_id_name_unique").on(table.workspaceId, table.name),
    index("sections_workspace_id_position_idx").on(
      table.workspaceId,
      table.position,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectSectionSchema = createSelectSchema(sections);
// Business validation (name length, position >= 0) lives in the service
// schemas — the generated schemas here only carry types.
const insertSectionSchema = createInsertSchema(sections).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  isActive: true,
});
const updateSectionSchema = createUpdateSchema(sections).pick({
  name: true,
  position: true,
});

export type { Section, InsertSection };
export { sections, selectSectionSchema, insertSectionSchema, updateSectionSchema };
