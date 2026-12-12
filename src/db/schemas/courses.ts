import {
  uuid,
  varchar,
  integer,
  timestamp,
  unique,
  index,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { orders } from "./orders";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type Course = typeof courses.$inferSelect;
type InsertCourse = typeof courses.$inferInsert;

// A firing round within one order ("Appetizers", "Mains"). `fired_at` null
// means not yet fired; firing stamps it on the course and its line items,
// flips the order to `in_progress` on the first fire, and emits the
// `order.course.fired` event the kitchen (Phase 5) and the depletion
// subscriber consume. Position is per order, starting at 1.
const courses = snakeCase.table(
  "courses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, {
        onDelete: "cascade",
      }),
    name: varchar("name", { length: 100 }).notNull(),
    position: integer("position").notNull(),
    firedAt: timestamp("fired_at", { withTimezone: true }),
    ...trackChanges,
  },
  (table) => [
    unique("courses_order_id_position_unique").on(
      table.orderId,
      table.position,
    ),
    index("courses_order_id_idx").on(table.orderId),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectCourseSchema = createSelectSchema(courses);
// Courses are service-constructed (position and fired_at are
// server-managed); the insert schema only documents the shape.
const insertCourseSchema = createInsertSchema(courses).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  orderId: true,
  position: true,
  firedAt: true,
});

export type { Course, InsertCourse };
export {
  courses,
  selectCourseSchema,
  insertCourseSchema,
};
