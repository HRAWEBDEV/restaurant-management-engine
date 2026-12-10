import {
  uuid,
  varchar,
  text,
  integer,
  timestamp,
  index,
  pgEnum,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { user } from "../../../auth-schema";
import { workspaces } from "./workspaces";
import { tables } from "./tables";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

// Lifecycle: pending -> confirmed -> seated, with cancelled / no_show
// reachable from pending and confirmed; seated, cancelled, and no_show are
// terminal. Seating a reservation assigns the table and drives the table's
// free -> seated transition.
const reservationStatuses = [
  "pending",
  "confirmed",
  "seated",
  "cancelled",
  "no_show",
] as const;

const reservationStatusEnum = pgEnum("reservation_status", reservationStatuses);

type Reservation = typeof reservations.$inferSelect;
type InsertReservation = typeof reservations.$inferInsert;

// A guest booking. `table_id` may stay null until seating assigns it;
// capacity (seat_count >= party_size) is validated at seat time and
// overridable with a reason. Deletion is a hard delete: reservations are
// planning records, not financial history.
const reservations = snakeCase.table(
  "reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    guestName: varchar("guest_name", { length: 100 }).notNull(),
    guestPhone: varchar("guest_phone", { length: 30 }),
    partySize: integer("party_size").notNull(),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    status: reservationStatusEnum("status").notNull().default("pending"),
    tableId: uuid("table_id").references(() => tables.id, {
      onDelete: "set null",
    }),
    notes: text("notes"),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    ...trackChanges,
  },
  (table) => [
    index("reservations_workspace_id_scheduled_for_idx").on(
      table.workspaceId,
      table.scheduledFor,
    ),
    index("reservations_table_id_idx").on(table.tableId),
  ],
);

const { createInsertSchema, createUpdateSchema, createSelectSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
// The zod factory widens pgEnum columns to string; re-tighten the status to
// its literal union so response types match the table type.
const selectReservationSchema = createSelectSchema(reservations).extend({
  status: z.enum(reservationStatuses),
});
// Business validation (party size > 0, guest name length) lives in the
// service schemas — the generated schemas here only carry types.
const insertReservationSchema = createInsertSchema(reservations).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  status: true,
  createdBy: true,
});
const updateReservationSchema = createUpdateSchema(reservations).pick({
  guestName: true,
  guestPhone: true,
  partySize: true,
  scheduledFor: true,
  tableId: true,
  notes: true,
});

export type { Reservation, InsertReservation };
export {
  reservationStatuses,
  reservationStatusEnum,
  reservations,
  selectReservationSchema,
  insertReservationSchema,
  updateReservationSchema,
};
