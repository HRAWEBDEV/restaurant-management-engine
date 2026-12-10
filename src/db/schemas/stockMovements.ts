import {
  bigserial,
  index,
  integer,
  pgEnum,
  numeric,
  snakeCase,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { ingredients } from "./ingredients";
import { user } from "../../../auth-schema";
import { z } from "@hono/zod-openapi";

const stockMovementTypes = [
  "receipt",
  "depletion",
  "waste",
  "count_adjustment",
  "manual_adjustment",
] as const;

const stockMovementSourceTypes = ["purchase_order", "stock_count", "order"] as const;

const stockMovementTypeEnum = pgEnum(
  "stock_movement_type",
  stockMovementTypes,
);

const stockMovementSourceTypeEnum = pgEnum(
  "stock_movement_source_type",
  stockMovementSourceTypes,
);

type StockMovement = typeof stockMovements.$inferSelect;
type InsertStockMovement = typeof stockMovements.$inferInsert;

// The append-only stock ledger — the single source of truth for on-hand
// stock (the projection sums `quantity`; no mutable on-hand column exists).
// `quantity` is signed and already normalized to the ingredient's base unit
// at write time through `unit_conversions` (minus depletes); `unit`
// denormalizes that base unit so every row of an ingredient sums directly.
// A mistaken entry is corrected by a counter-movement with a reason, never
// an update; rows leave only with their transaction (rollback).
const stockMovements = snakeCase.table(
  "stock_movements",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    ingredientId: uuid("ingredient_id")
      .notNull()
      .references(() => ingredients.id, {
        onDelete: "cascade",
      }),
    type: stockMovementTypeEnum("type").notNull(),
    quantity: numeric("quantity", {
      precision: 14,
      scale: 4,
      mode: "number",
    }).notNull(),
    unit: varchar("unit", { length: 50 }).notNull(),
    // Per-base-unit cost in integer minor units when known (receipts); null
    // otherwise. Receipts normalize a purchase order line's per-ordered-unit
    // cost through the conversion factor (rounded half-up); exact per-unit
    // accounting stays on the PO line.
    unitCost: integer("unit_cost"),
    // The entity the movement derives from, when it does; `source_id` is
    // deliberately untyped (polymorphic — a PO id, a count id, later an
    // order line id) and validated by the writer service.
    sourceType: stockMovementSourceTypeEnum("source_type"),
    sourceId: uuid("source_id"),
    actorUserId: text("actor_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    reason: varchar("reason", { length: 255 }),
    // Append-only: no updated_at; created_at doubles as the ordering key
    // for time-range projections.
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("stock_movements_workspace_ingredient_seq_idx").on(
      table.workspaceId,
      table.ingredientId,
      table.seq,
    ),
    index("stock_movements_workspace_created_at_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
// The zod factory widens pgEnum columns to string; re-tighten the movement
// enums to their literal unions so response types match the table type.
const selectStockMovementSchema = createSelectSchema(stockMovements).extend({
  type: z.enum(stockMovementTypes),
  sourceType: z.enum(stockMovementSourceTypes).nullable(),
});
// Every column is service-decided (the ledger has exactly one writer,
// InventoryMovementsService); the insert schema only documents the shape.
const insertStockMovementSchema = createInsertSchema(stockMovements).omit({
  seq: true,
  createdAt: true,
});

export type { StockMovement, InsertStockMovement };
export {
  stockMovementTypes,
  stockMovementSourceTypes,
  stockMovementTypeEnum,
  stockMovementSourceTypeEnum,
  stockMovements,
  selectStockMovementSchema,
  insertStockMovementSchema,
};
