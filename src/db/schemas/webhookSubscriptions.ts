import {
  boolean,
  index,
  jsonb,
  snakeCase,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { workspaces } from "./workspaces";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

type WebhookSubscription = typeof webhookSubscriptions.$inferSelect;
type InsertWebhookSubscription = typeof webhookSubscriptions.$inferInsert;

const webhookSubscriptions = snakeCase.table(
  "webhook_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    // http(s) target the delivery worker POSTs envelopes to.
    url: text("url").notNull(),
    // AES-256-GCM ciphertext (iv:authTag:ciphertext, base64 segments); the
    // worker needs the plaintext to sign, so the secret is encrypted, not
    // hashed. Never part of an API response.
    secretEncrypted: text("secret_encrypted").notNull(),
    // Event type filter; empty = all events (validated against the registry
    // at the route layer).
    eventTypes: jsonb("event_types").$type<string[]>().notNull().default([]),
    isActive: boolean("is_active").notNull().default(true),
    ...trackChanges,
  },
  (table) => [
    index("webhook_subscriptions_workspace_id_idx").on(table.workspaceId),
  ],
);

const { createInsertSchema, createSelectSchema, createUpdateSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectWebhookSubscriptionSchema = createSelectSchema(webhookSubscriptions);
// The API-facing subscription shape: the encrypted secret never leaves the
// server; the plaintext secret is returned once, on create, only.
const publicWebhookSubscriptionSchema = createSelectSchema(
  webhookSubscriptions,
).omit({
  secretEncrypted: true,
});
const insertWebhookSubscriptionSchema = createInsertSchema(
  webhookSubscriptions,
).omit({
  id: true,
  workspaceId: true,
  secretEncrypted: true,
  createdAt: true,
  updatedAt: true,
});
const updateWebhookSubscriptionSchema = createUpdateSchema(
  webhookSubscriptions,
).pick({
  url: true,
  eventTypes: true,
  isActive: true,
});

export type {
  WebhookSubscription,
  InsertWebhookSubscription,
};
export {
  webhookSubscriptions,
  selectWebhookSubscriptionSchema,
  publicWebhookSubscriptionSchema,
  insertWebhookSubscriptionSchema,
  updateWebhookSubscriptionSchema,
};
