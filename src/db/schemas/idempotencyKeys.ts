import {
  uuid,
  varchar,
  integer,
  jsonb,
  unique,
  index,
  snakeCase,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type IdempotencyKey = typeof idempotencyKeys.$inferSelect;
type InsertIdempotencyKey = typeof idempotencyKeys.$inferInsert;

// The persistence behind the `Idempotency-Key` header: the first execution
// of a mutation claims the key (a claim row without a response marks the
// request in flight and serializes concurrent retries), then stores the
// response once committed. Replays return the stored response verbatim;
// the same key with a different request hash is a 409 — a key means *this*
// operation, not "whatever comes next".
const idempotencyKeys = snakeCase.table(
  "idempotency_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    key: varchar("key", { length: 255 }).notNull(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    ...trackChanges,
  },
  (table) => [
    unique("idempotency_keys_workspace_id_key_unique").on(
      table.workspaceId,
      table.key,
    ),
    index("idempotency_keys_workspace_id_created_at_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectIdempotencyKeySchema = createSelectSchema(idempotencyKeys);
// Rows are service-constructed end to end; the insert schema only
// documents the shape.
const insertIdempotencyKeySchema = createInsertSchema(idempotencyKeys).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  responseStatus: true,
  responseBody: true,
});

export type { IdempotencyKey, InsertIdempotencyKey };
export {
  idempotencyKeys,
  selectIdempotencyKeySchema,
  insertIdempotencyKeySchema,
};
