import {
  uuid,
  varchar,
  text,
  unique,
  index,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { organizations } from "./organizations";
import { trackChanges } from "../utils/trackChanges";
import { user } from "../../../auth-schema";
import { z } from "@hono/zod-openapi";

type Workspace = typeof workspaces.$inferSelect;
type InsertWorkspace = typeof workspaces.$inferInsert;

const workspaces = snakeCase.table(
  "workspaces",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    slug: varchar("slug", { length: 150 }).notNull().unique(),
    description: text("description"),
    // Money & time settings: orders, payments, EOD close, and reporting read
    // these instead of hardcoding. Currency is ISO-4217 alphabetic; timezone
    // is an IANA name; the boundary is the local time-of-day a business day
    // rolls over ("HH:MM").
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    timezone: varchar("timezone", { length: 64 }).notNull().default("UTC"),
    businessDayBoundary: varchar("business_day_boundary", {
      length: 5,
    })
      .notNull()
      .default("00:00"),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    ...trackChanges,
  },
  (table) => [
    unique("workspaces_id_organization_id_unique").on(
      table.id,
      table.organizationId,
    ),
    // The organization's workspaces; previously only covered as the second
    // composite-unique-key column.
    index("workspaces_organization_id_idx").on(table.organizationId),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectWorkspaceSchema = createSelectSchema(workspaces);
const insertWorkspaceSchema = createInsertSchema(workspaces).omit({
  id: true,
  updatedAt: true,
  createdAt: true,
  createdBy: true,
  slug: true,
});
const updateWorkspaceSchema = createUpdateSchema(workspaces).pick({
  name: true,
  description: true,
  id: true,
  currency: true,
  timezone: true,
  businessDayBoundary: true,
});
export type { Workspace, InsertWorkspace };
export {
  workspaces,
  selectWorkspaceSchema,
  insertWorkspaceSchema,
  updateWorkspaceSchema,
};
