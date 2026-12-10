import {
  index,
  pgEnum,
  snakeCase,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

const stockCountStatuses = ["open", "completed"] as const;

const stockCountStatusEnum = pgEnum(
  "stock_count_status",
  stockCountStatuses,
);

type StockCount = typeof stockCounts.$inferSelect;
type InsertStockCount = typeof stockCounts.$inferInsert;

// The header of a physical stock take. One open count per workspace at a
// time (partial unique index); the count sheet lives on the client until
// completion, which stores the counted lines and writes one
// count_adjustment movement per line (variance = counted - ledger
// balance).
const stockCounts = snakeCase.table(
  "stock_counts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    status: stockCountStatusEnum("status").notNull().default("open"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    ...trackChanges,
  },
  (table) => [
    uniqueIndex("stock_counts_workspace_open_unique")
      .on(table.workspaceId)
      .where(sql`${table.status} = 'open'`),
    index("stock_counts_workspace_created_at_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
// The zod factory widens pgEnum columns to string; re-tighten the status to
// its literal union so response types match the table type.
const selectStockCountSchema = createSelectSchema(stockCounts).extend({
  status: z.enum(stockCountStatuses),
});
const insertStockCountSchema = createInsertSchema(stockCounts).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  workspaceId: true,
  status: true,
  completedAt: true,
});

export type { StockCount, InsertStockCount };
export {
  stockCountStatuses,
  stockCountStatusEnum,
  stockCounts,
  selectStockCountSchema,
  insertStockCountSchema,
};
