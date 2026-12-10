import {
  uuid,
  varchar,
  text,
  boolean,
  unique,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type Supplier = typeof suppliers.$inferSelect;
type InsertSupplier = typeof suppliers.$inferInsert;

// A vendor ingredients are purchased from. Suppliers are never hard-deleted
// through the api (PATCH flips `is_active`); purchase orders keep
// referencing them, so rows stay addressable history.
const suppliers = snakeCase.table(
  "suppliers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    email: varchar("email", { length: 255 }),
    phone: varchar("phone", { length: 50 }),
    notes: text("notes"),
    isActive: boolean("is_active").notNull().default(true),
    ...trackChanges,
  },
  (table) => [
    unique("suppliers_workspace_id_name_unique").on(
      table.workspaceId,
      table.name,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectSupplierSchema = createSelectSchema(suppliers);
const insertSupplierSchema = createInsertSchema(suppliers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  isActive: true,
});
const updateSupplierSchema = createUpdateSchema(suppliers).pick({
  name: true,
  email: true,
  phone: true,
  notes: true,
  isActive: true,
});

export type { Supplier, InsertSupplier };
export {
  suppliers,
  selectSupplierSchema,
  insertSupplierSchema,
  updateSupplierSchema,
};
