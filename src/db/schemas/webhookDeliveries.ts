import {
  bigint,
  index,
  integer,
  pgEnum,
  snakeCase,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { domainEvents } from "./domainEvents";
import { webhookSubscriptions } from "./webhookSubscriptions";
import { trackChanges } from "../utils/trackChanges";
import { z } from "@hono/zod-openapi";

const webhookDeliveryStatuses = [
  "pending",
  "delivered",
  "dead_letter",
] as const;

const webhookDeliveryStatus = pgEnum(
  "webhook_delivery_status",
  webhookDeliveryStatuses,
);

type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
type InsertWebhookDelivery = typeof webhookDeliveries.$inferInsert;
type WebhookDeliveryStatus = (typeof webhookDeliveryStatuses)[number];

// Mutable by design (unlike domain_events): retries advance attempts,
// next_attempt_at, and status until delivered or dead-lettered.
const webhookDeliveries = snakeCase.table(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    subscriptionId: uuid("subscription_id")
      .notNull()
      .references(() => webhookSubscriptions.id, {
        onDelete: "cascade",
      }),
    // The event's seq — the pair (subscription_id, event_seq) is unique, so
    // enqueue is idempotent and redelivery never duplicates a row.
    eventSeq: bigint("event_seq", { mode: "number" })
      .notNull()
      .references(() => domainEvents.seq, {
        onDelete: "cascade",
      }),
    status: webhookDeliveryStatus("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastResponseCode: integer("last_response_code"),
    lastError: text("last_error"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    ...trackChanges,
  },
  (table) => [
    unique("webhook_deliveries_subscription_event_seq_unique").on(
      table.subscriptionId,
      table.eventSeq,
    ),
    // The poller's due-batch scan.
    index("webhook_deliveries_due_idx").on(
      table.status,
      table.nextAttemptAt,
    ),
    // The per-subscription delivery listing, newest event first.
    index("webhook_deliveries_subscription_idx").on(
      table.subscriptionId,
      table.eventSeq.desc(),
    ),
  ],
);

const { createInsertSchema, createSelectSchema, createUpdateSchema } =
  createSchemaFactory({
    zodInstance: z,
  });
const selectWebhookDeliverySchema = createSelectSchema(webhookDeliveries);
const insertWebhookDeliverySchema = createInsertSchema(webhookDeliveries).omit(
  {
    id: true,
    createdAt: true,
    updatedAt: true,
  },
);
const updateWebhookDeliverySchema = createUpdateSchema(webhookDeliveries).pick({
  status: true,
  nextAttemptAt: true,
});

export type {
  WebhookDelivery,
  WebhookDeliveryStatus,
  InsertWebhookDelivery,
};
export {
  webhookDeliveries,
  webhookDeliveryStatuses,
  webhookDeliveryStatus,
  selectWebhookDeliverySchema,
  insertWebhookDeliverySchema,
  updateWebhookDeliverySchema,
};
