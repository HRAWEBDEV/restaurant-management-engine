import {
  uuid,
  varchar,
  integer,
  unique,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type KitchenStation = typeof kitchenStations.$inferSelect;
type InsertKitchenStation = typeof kitchenStations.$inferInsert;

// Simple for Phase 1: a named prep station items can be routed to. Routing
// rules (and their tables) extend this in Phase 5.
const kitchenStations = snakeCase.table(
  "kitchen_stations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    position: integer("position").notNull().default(0),
    ...trackChanges,
  },
  (table) => [
    unique("kitchen_stations_workspace_id_name_unique").on(
      table.workspaceId,
      table.name,
    ),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectKitchenStationSchema = createSelectSchema(kitchenStations);
const insertKitchenStationSchema = createInsertSchema(kitchenStations).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
});
// Phase 5: position is the routing config — the station first by position
// is the default station items without a station_id route to.
const updateKitchenStationSchema = createUpdateSchema(kitchenStations).pick({
  name: true,
  position: true,
});

export type { KitchenStation, InsertKitchenStation };
export {
  kitchenStations,
  selectKitchenStationSchema,
  insertKitchenStationSchema,
  updateKitchenStationSchema,
};
