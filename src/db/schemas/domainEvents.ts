import {
  bigserial,
  index,
  jsonb,
  snakeCase,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createSchemaFactory } from "drizzle-orm/zod";
import { organizations } from "./organizations";
import { workspaces } from "./workspaces";
import { user } from "../../../auth-schema";
import { z } from "@hono/zod-openapi";

type DomainEventPayload = Record<string, unknown>;

type DomainEvent = typeof domainEvents.$inferSelect;
type InsertDomainEvent = typeof domainEvents.$inferInsert;

// Append-only: no trackChanges (no updated_at); rows are never updated.
// `seq` is the identity — the id clients see in every envelope and the
// cursor SSE reconnects use (`since=` / Last-Event-ID).
const domainEvents = snakeCase.table(
  "domain_events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, {
        onDelete: "cascade",
      }),
    // Every operational event is workspace-scoped; org-level changes stay
    // audit-only (activity_logs), so this stays NOT NULL.
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, {
        onDelete: "cascade",
      }),
    // Dotted lowercase domain.entity.action, mirroring the audit action
    // vocabulary; the legal strings live in src/events/eventTypes.ts.
    type: varchar("type", { length: 64 }).notNull(),
    // Notification-only: the entity id keyed per entity (e.g. categoryId);
    // consumers refetch state through normal GET endpoints.
    payload: jsonb("payload").$type<DomainEventPayload>().notNull(),
    actorUserId: text("actor_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("domain_events_workspace_id_seq_idx").on(table.workspaceId, table.seq),
    index("domain_events_type_seq_idx").on(table.type, table.seq),
  ],
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});
const selectDomainEventSchema = createSelectSchema(domainEvents);
const insertDomainEventSchema = createInsertSchema(domainEvents).omit({
  seq: true,
  occurredAt: true,
});

export type {
  DomainEvent,
  DomainEventPayload,
  InsertDomainEvent,
};
export { domainEvents, selectDomainEventSchema, insertDomainEventSchema };
