import {
  uuid,
  integer,
  time,
  date,
  index,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { menuItems } from "./menuItems";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type AvailabilityWindow = typeof availabilityWindows.$inferSelect;
type InsertAvailabilityWindow = typeof availabilityWindows.$inferInsert;

// A recurring orderable window for a menu item ("weekdays 11:00-14:00").
// days_of_week is 0 = Sunday .. 6 = Saturday (JS Date.getDay). A window where
// end_time < start_time wraps midnight with days_of_week naming the start
// day ("late night": 22:00-02:00 on Friday runs into Saturday small hours).
// An item with no windows is always available (time-wise); the effective
// date range is optional seasonal scoping, inclusive on both ends. The
// workspace scope rides on the parent item.
const availabilityWindows = snakeCase.table(
  "availability_windows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    menuItemId: uuid("menu_item_id")
      .notNull()
      .references(() => menuItems.id, {
        onDelete: "cascade",
      }),
    daysOfWeek: integer("days_of_week").array().notNull(),
    startTime: time("start_time").notNull(),
    endTime: time("end_time").notNull(),
    effectiveFrom: date("effective_from"),
    effectiveUntil: date("effective_until"),
    ...trackChanges,
  },
  (table) => [
    index("availability_windows_menu_item_id_idx").on(table.menuItemId),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectAvailabilityWindowSchema = createSelectSchema(availabilityWindows);
// Business validation (day-of-week range, time formats, start !== end)
// lives in the service schemas — the generated schemas carry types.
const insertAvailabilityWindowSchema = createInsertSchema(
  availabilityWindows,
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  menuItemId: true,
});
const updateAvailabilityWindowSchema = createUpdateSchema(
  availabilityWindows,
).pick({
  daysOfWeek: true,
  startTime: true,
  endTime: true,
  effectiveFrom: true,
  effectiveUntil: true,
});

export type { AvailabilityWindow, InsertAvailabilityWindow };
export {
  availabilityWindows,
  selectAvailabilityWindowSchema,
  insertAvailabilityWindowSchema,
  updateAvailabilityWindowSchema,
};
