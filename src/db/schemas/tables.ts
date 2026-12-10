import {
  uuid,
  varchar,
  integer,
  boolean,
  unique,
  index,
  pgEnum,
  snakeCase,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { sections } from "./sections";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

// The table state machine (docs/plan/03-floor.md): free -> seated -> ordered
// -> bill_requested -> dirty -> free, with the exceptional seated -> free
// walk-out edge. `ordered`/`bill_requested` transitions are driven by order
// (Phase 4) and payment (Phase 6) events; seating and cleaning run through
// the floor routes today.
const tableStates = ["free", "seated", "ordered", "bill_requested", "dirty"] as const;

const tableStateEnum = pgEnum("table_state", tableStates);

type Table = typeof tables.$inferSelect;
type InsertTable = typeof tables.$inferInsert;

// A physical dining table. `seat_count` drives reservation capacity checks;
// `pos_x`/`pos_y` are the saved floor-grid coordinates (layout). `merged_
// into_id` points at the surviving table of a merge — merged children stay
// rows but are hidden from the grid and cannot be seated. Deletion is an
// archive (`is_active = false`): Phase 4 orders will reference tables and
// the state history must stay readable.
const tables = snakeCase.table(
  "tables",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    sectionId: uuid("section_id").references(() => sections.id, {
      onDelete: "set null",
    }),
    name: varchar("name", { length: 50 }).notNull(),
    seatCount: integer("seat_count").notNull(),
    state: tableStateEnum("state").notNull().default("free"),
    posX: integer("pos_x"),
    posY: integer("pos_y"),
    mergedIntoId: uuid("merged_into_id").references((): AnyPgColumn => tables.id, {
      onDelete: "set null",
    }),
    isActive: boolean("is_active").notNull().default(true),
    ...trackChanges,
  },
  (table) => [
    unique("tables_workspace_id_name_unique").on(table.workspaceId, table.name),
    index("tables_workspace_id_section_id_idx").on(
      table.workspaceId,
      table.sectionId,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
// The zod factory widens pgEnum columns to string; re-tighten the state to
// its literal union so response types match the table type.
const selectTableSchema = createSelectSchema(tables).extend({
  state: z.enum(tableStates),
});
// Business validation (seat count > 0, name length) lives in the service
// schemas — the generated schemas here only carry types.
const insertTableSchema = createInsertSchema(tables).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  state: true,
  mergedIntoId: true,
  isActive: true,
});
const updateTableSchema = createUpdateSchema(tables).pick({
  name: true,
  seatCount: true,
  sectionId: true,
  posX: true,
  posY: true,
});

export type { Table, InsertTable };
export {
  tableStates,
  tableStateEnum,
  tables,
  selectTableSchema,
  insertTableSchema,
  updateTableSchema,
};
