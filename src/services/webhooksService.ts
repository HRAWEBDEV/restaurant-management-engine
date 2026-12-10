import { z } from "@hono/zod-openapi";
import { and, asc, desc, eq, lte, lt } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { domainEventTypeSchema } from "../events/eventTypes";
import {
  domainEvents,
  type DomainEvent,
} from "../db/schemas/domainEvents";
import {
  selectWebhookDeliverySchema,
  webhookDeliveries,
  type WebhookDelivery,
} from "../db/schemas/webhookDeliveries";
import {
  publicWebhookSubscriptionSchema,
  webhookSubscriptions,
  type WebhookSubscription,
} from "../db/schemas/webhookSubscriptions";
import { workspaces } from "../db/schemas/workspaces";
import { webhookSubscriptionActivity } from "../utils/activityDefinitions";
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
} from "../utils/webhookSecrets";
import { InternalError } from "../utils/InternalError";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

/**
 * Exponential backoff between delivery attempts (~1m / 5m / 30m / 2h); a
 * delivery dead-letters once attempts exhaust the schedule.
 */
const webhookDeliveryBackoffMs = [
  60_000,
  300_000,
  1_800_000,
  7_200_000,
] as const;

const maxWebhookDeliveryAttempts = 5;

const defaultWebhookDeliveriesLimit = 50;
const maxWebhookDeliveriesLimit = 100;

/**
 * The delivery worker only speaks http(s); the refinement is a subscription
 * invariant, not just API syntax, so it lives with the service schemas.
 */
const httpWebhookUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => /^https?:\/\//.test(value), {
    message: "url must be an http(s) URL",
  });

const createWebhookSubscriptionSchema = z.object({
  url: httpWebhookUrlSchema,
  // Registry-validated event type filter; empty (the default) = all events.
  eventTypes: z.array(domainEventTypeSchema).default([]),
  isActive: z.boolean().optional(),
});

type CreateWebhookSubscriptionInput = z.infer<
  typeof createWebhookSubscriptionSchema
>;

type CreateWebhookSubscriptionProps = CreateWebhookSubscriptionInput & {
  workspaceId: string;
  userId: string;
};

const createWebhookSubscriptionResponseSchema = z.object({
  subscription: publicWebhookSubscriptionSchema.nullable(),
  /** Plaintext signing secret — returned once, on create, never again. */
  secret: z.string().nullable(),
});

type CreateWebhookSubscriptionResponse = z.infer<
  typeof createWebhookSubscriptionResponseSchema
>;

const updateWebhookSubscriptionSchema = z.object({
  url: httpWebhookUrlSchema.optional(),
  eventTypes: z.array(domainEventTypeSchema).optional(),
  isActive: z.boolean().optional(),
});

type UpdateWebhookSubscriptionInput = z.infer<
  typeof updateWebhookSubscriptionSchema
>;

type UpdateWebhookSubscriptionProps = UpdateWebhookSubscriptionInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const webhookSubscriptionResponseSchema = z.object({
  subscription: publicWebhookSubscriptionSchema.nullable(),
});

type WebhookSubscriptionResponse = z.infer<
  typeof webhookSubscriptionResponseSchema
>;

const getWebhookSubscriptionsResponseSchema = z.object({
  subscriptions: z.array(publicWebhookSubscriptionSchema),
});

type GetWebhookSubscriptionsResponse = z.infer<
  typeof getWebhookSubscriptionsResponseSchema
>;

const webhookDeliveryWithEventSchema = selectWebhookDeliverySchema.extend({
  eventType: z.string().nullable(),
});

type WebhookDeliveryWithEvent = z.infer<typeof webhookDeliveryWithEventSchema>;

const getWebhookDeliveriesResponseSchema = z.object({
  deliveries: z.array(webhookDeliveryWithEventSchema),
});

type GetWebhookDeliveriesResponse = z.infer<
  typeof getWebhookDeliveriesResponseSchema
>;

type GetWebhookDeliveriesProps = {
  subscriptionId: string;
  workspaceId: string;
  /** Cursor: only deliveries with a smaller event seq are returned. */
  before?: number;
  limit?: number;
};

const redeliverWebhookDeliveryResponseSchema = z.object({
  delivery: webhookDeliveryWithEventSchema.nullable(),
});

type RedeliverWebhookDeliveryResponse = z.infer<
  typeof redeliverWebhookDeliveryResponseSchema
>;

type RedeliverWebhookDeliveryProps = {
  subscriptionId: string;
  deliveryId: string;
  workspaceId: string;
};

type DueWebhookDelivery = {
  delivery: WebhookDelivery;
  subscription: WebhookSubscription;
  event: DomainEvent;
  /** Plaintext signing secret, decrypted for the outbound POST. */
  secret: string;
};

type PublicWebhookSubscription = z.infer<
  typeof publicWebhookSubscriptionSchema
>;

/**
 * Strips the encrypted secret from a row for API responses; the plaintext
 * is returned once on create, the ciphertext never leaves the server.
 */
function toPublicWebhookSubscription(
  subscription: WebhookSubscription,
): PublicWebhookSubscription {
  const { secretEncrypted, ...publicSubscription } = subscription;
  return publicSubscription;
}

/**
 * Data access service for webhook subscriptions and their table-driven
 * deliveries (docs/plan/09-platform-integrations.md § 1).
 *
 * Subscriptions are workspace-scoped; permissions are enforced by the route
 * layer. Delivery is table-driven with no external queue: each committed
 * event inserts one pending `webhook_deliveries` row per matching active
 * subscription (idempotent on the unique subscription_id + event_seq), and
 * the delivery worker polls due rows. The worker composes this service for
 * claim/attempt transitions while owning the HTTP transport itself.
 *
 * Subscription changes write audit rows; they emit no domain events —
 * events cover operational entities, and delivery machinery is config.
 * Delivery attempt transitions are machine churn and stay unaudited.
 */
class WebhooksService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns the workspace's subscriptions. The encrypted secret never
   * leaves the server; responses use the public shape.
   */
  async getWebhookSubscriptions(
    props: { workspaceId: string },
  ): Promise<GetWebhookSubscriptionsResponse> {
    const subscriptions = await this.db
      .select()
      .from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.workspaceId, props.workspaceId))
      .orderBy(asc(webhookSubscriptions.createdAt));

    return {
      subscriptions: subscriptions.map(toPublicWebhookSubscription),
    };
  }

  /**
   * Returns a single subscription scoped to the workspace, or null when the
   * id is unknown or belongs to another workspace.
   */
  async getWebhookSubscriptionById(props: {
    id: string;
    workspaceId: string;
  }): Promise<{ subscription: WebhookSubscription | null }> {
    const [subscription] = await this.db
      .select()
      .from(webhookSubscriptions)
      .where(
        and(
          eq(webhookSubscriptions.id, props.id),
          eq(webhookSubscriptions.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return { subscription: subscription ?? null };
  }

  /**
   * Creates a subscription in the workspace. The server generates the
   * signing secret, stores only its AES-256-GCM ciphertext, and returns the
   * plaintext exactly once — the subscriber's manager stores it; rotation
   * arrives with Phase 9. A `webhook_subscription.created` activity row is
   * written on the same transaction.
   *
   * Returns null when the workspace does not exist.
   */
  async createWebhookSubscription(
    props: CreateWebhookSubscriptionProps,
  ): Promise<CreateWebhookSubscriptionResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { subscription: null, secret: null };
    }

    const secret = generateWebhookSecret();
    const actorLabel = await this.getActorLabel(props.userId);

    const subscription = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(webhookSubscriptions)
        .values({
          workspaceId: props.workspaceId,
          url: props.url,
          secretEncrypted: encryptWebhookSecret(secret),
          eventTypes: props.eventTypes,
          isActive: props.isActive ?? true,
        })
        .returning();

      if (!created) {
        throw new InternalError("webhook subscription insert returned no row");
      }

      await new ActivityLogger(tx).recordChange(webhookSubscriptionActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "created",
        entityId: created.id,
        after: created,
      });

      return created;
    });

    return { subscription: toPublicWebhookSubscription(subscription), secret };
  }

  /**
   * Updates a subscription's url, event type filter, and/or active flag
   * scoped to the workspace. A no-change request returns the current row
   * without writing an audit row. A `webhook_subscription.updated` activity
   * row with the field-level diff is written on the same transaction.
   *
   * Returns null when the subscription does not exist in this workspace.
   */
  async updateWebhookSubscription(
    props: UpdateWebhookSubscriptionProps,
  ): Promise<WebhookSubscriptionResponse> {
    const { subscription: existing } = await this.getWebhookSubscriptionById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { subscription: null };
    }

    const values: Partial<typeof webhookSubscriptions.$inferInsert> = {};

    if (props.url !== undefined && props.url !== existing.url) {
      values.url = props.url;
    }

    if (props.eventTypes !== undefined) {
      const isSameList =
        props.eventTypes.length === existing.eventTypes.length &&
        props.eventTypes.every((type) => existing.eventTypes.includes(type));
      if (!isSameList) {
        values.eventTypes = props.eventTypes;
      }
    }

    if (props.isActive !== undefined && props.isActive !== existing.isActive) {
      values.isActive = props.isActive;
    }

    if (Object.keys(values).length === 0) {
      return { subscription: toPublicWebhookSubscription(existing) };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { subscription: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    return {
      subscription: await this.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(webhookSubscriptions)
          .set(values)
          .where(eq(webhookSubscriptions.id, props.id))
          .returning();

        if (!updated) {
          throw new InternalError("webhook subscription update returned no row");
        }

        await new ActivityLogger(tx).recordChange(webhookSubscriptionActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: updated.id,
          before: existing,
          after: updated,
        });

        return updated;
      }).then(toPublicWebhookSubscription),
    };
  }

  /**
   * Hard-deletes a subscription; its deliveries cascade. A
   * `webhook_subscription.deleted` activity row is written on the same
   * transaction.
   *
   * Returns null when the subscription does not exist in this workspace.
   */
  async deleteWebhookSubscription(props: {
    id: string;
    workspaceId: string;
    userId: string;
  }): Promise<WebhookSubscriptionResponse> {
    const { subscription: existing } = await this.getWebhookSubscriptionById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { subscription: null };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { subscription: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    return {
      subscription: await this.db.transaction(async (tx) => {
        const [deleted] = await tx
          .delete(webhookSubscriptions)
          .where(eq(webhookSubscriptions.id, props.id))
          .returning();

        if (!deleted) {
          throw new InternalError("webhook subscription delete returned no row");
        }

        await new ActivityLogger(tx).recordChange(webhookSubscriptionActivity, {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "deleted",
          entityId: deleted.id,
          before: existing,
        });

        return deleted;
      }).then(toPublicWebhookSubscription),
    };
  }

  /**
   * Lists a subscription's deliveries, newest event first, optionally
   * paginated with the `before` event-seq cursor. Callers resolve the
   * subscription's workspace first (getWebhookSubscriptionById) so a foreign
   * id 404s before this runs. The event type rides along for display.
   */
  async getWebhookDeliveries(
    props: GetWebhookDeliveriesProps,
  ): Promise<GetWebhookDeliveriesResponse> {
    const conditions = [
      eq(webhookDeliveries.subscriptionId, props.subscriptionId),
      eq(webhookSubscriptions.workspaceId, props.workspaceId),
    ];

    if (props.before !== undefined) {
      conditions.push(lt(webhookDeliveries.eventSeq, props.before));
    }

    const limit = Math.min(
      props.limit ?? defaultWebhookDeliveriesLimit,
      maxWebhookDeliveriesLimit,
    );

    const rows = await this.db
      .select({
        delivery: webhookDeliveries,
        eventType: domainEvents.type,
      })
      .from(webhookDeliveries)
      .innerJoin(
        webhookSubscriptions,
        eq(webhookDeliveries.subscriptionId, webhookSubscriptions.id),
      )
      .leftJoin(domainEvents, eq(webhookDeliveries.eventSeq, domainEvents.seq))
      .where(and(...conditions))
      .orderBy(desc(webhookDeliveries.eventSeq))
      .limit(limit);

    const deliveries: WebhookDeliveryWithEvent[] = rows.map((row) => ({
      ...row.delivery,
      eventType: row.eventType ?? null,
    }));

    return { deliveries };
  }

  /**
   * Resets one delivery for another round of attempts (status pending,
   * attempts cleared, due immediately). A delivery that is already pending
   * is returned untouched — redelivery is idempotent on
   * (subscription_id, event_seq). The caller triggers the worker so the
   * reset row fires with low latency.
   *
   * Returns null when the subscription or delivery id is unknown, or the
   * subscription belongs to another workspace.
   */
  async redeliverWebhookDelivery(
    props: RedeliverWebhookDeliveryProps,
  ): Promise<RedeliverWebhookDeliveryResponse> {
    const { subscription } = await this.getWebhookSubscriptionById({
      id: props.subscriptionId,
      workspaceId: props.workspaceId,
    });

    if (!subscription) {
      return { delivery: null };
    }

    const [existing] = await this.db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.id, props.deliveryId),
          eq(webhookDeliveries.subscriptionId, props.subscriptionId),
        ),
      )
      .limit(1);

    if (!existing) {
      return { delivery: null };
    }

    if (existing.status === "pending") {
      return { delivery: { ...existing, eventType: null } };
    }

    const [reset] = await this.db
      .update(webhookDeliveries)
      .set({
        status: "pending",
        attempts: 0,
        nextAttemptAt: new Date(),
        lastError: null,
      })
      .where(eq(webhookDeliveries.id, props.deliveryId))
      .returning();

    if (!reset) {
      throw new InternalError("webhook delivery reset returned no row");
    }

    return { delivery: { ...reset, eventType: null } };
  }

  /**
   * Enqueues one pending delivery row per active subscription of the
   * event's workspace that matches the event's type (an empty filter
   * matches everything). Idempotent on the unique
   * (subscription_id, event_seq), so a replayed event never duplicates
   * rows. Returns the number of rows inserted; the caller triggers the
   * delivery worker when it is greater than zero.
   */
  async enqueueDeliveriesForEvent(event: DomainEvent): Promise<number> {
    const subscriptions = await this.db
      .select()
      .from(webhookSubscriptions)
      .where(
        and(
          eq(webhookSubscriptions.workspaceId, event.workspaceId),
          eq(webhookSubscriptions.isActive, true),
        ),
      );

    const matching = subscriptions.filter(
      (subscription) =>
        subscription.eventTypes.length === 0 ||
        subscription.eventTypes.includes(event.type),
    );

    if (matching.length === 0) {
      return 0;
    }

    const inserted = await this.db
      .insert(webhookDeliveries)
      .values(
        matching.map((subscription) => ({
          subscriptionId: subscription.id,
          eventSeq: event.seq,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: webhookDeliveries.id });

    return inserted.length;
  }

  /**
   * Claims due pending deliveries (next attempt now or past), oldest due
   * first, with everything the worker needs to POST: the subscription's url,
   * the decrypted signing secret, and the event for the envelope.
   */
  async claimDueDeliveries(props: {
    now: Date;
    limit: number;
  }): Promise<DueWebhookDelivery[]> {
    const rows = await this.db
      .select({
        delivery: webhookDeliveries,
        subscription: webhookSubscriptions,
        event: domainEvents,
      })
      .from(webhookDeliveries)
      .innerJoin(
        webhookSubscriptions,
        eq(webhookDeliveries.subscriptionId, webhookSubscriptions.id),
      )
      .innerJoin(domainEvents, eq(webhookDeliveries.eventSeq, domainEvents.seq))
      .where(
        and(
          eq(webhookDeliveries.status, "pending"),
          lte(webhookDeliveries.nextAttemptAt, props.now),
        ),
      )
      .orderBy(asc(webhookDeliveries.nextAttemptAt))
      .limit(props.limit);

    return rows.map((row) => ({
      delivery: row.delivery,
      subscription: row.subscription,
      event: row.event,
      secret: decryptWebhookSecret(row.subscription.secretEncrypted),
    }));
  }

  /**
   * Records one delivery attempt's outcome. Success marks the row
   * delivered; failure schedules the next attempt on the backoff ladder and
   * dead-letters once attempts are exhausted. Attempt transitions are
   * machine churn — no audit row.
   */
  async recordWebhookDeliveryAttempt(props: {
    deliveryId: string;
    success: boolean;
    responseCode: number | null;
    error: string | null;
    now?: Date;
  }): Promise<WebhookDelivery> {
    const now = props.now ?? new Date();

    const [existing] = await this.db
      .select({ attempts: webhookDeliveries.attempts })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.id, props.deliveryId))
      .limit(1);

    if (!existing) {
      throw new InternalError("webhook delivery attempt row is missing");
    }

    const attempts = existing.attempts + 1;
    const deadLetter = attempts >= maxWebhookDeliveryAttempts;
    const backoffMs =
      webhookDeliveryBackoffMs[
        Math.min(attempts, webhookDeliveryBackoffMs.length) - 1
      ] ?? webhookDeliveryBackoffMs.at(-1) ?? 0;

    const [updated] = await this.db
      .update(webhookDeliveries)
      .set(
        props.success
          ? {
              status: "delivered",
              attempts,
              lastAttemptAt: now,
              lastResponseCode: props.responseCode,
              lastError: null,
              deliveredAt: now,
            }
          : {
              status: deadLetter ? "dead_letter" : "pending",
              attempts,
              lastAttemptAt: now,
              lastResponseCode: props.responseCode,
              lastError: props.error,
              nextAttemptAt: new Date(now.getTime() + backoffMs),
            },
      )
      .where(eq(webhookDeliveries.id, props.deliveryId))
      .returning();

    if (!updated) {
      throw new InternalError("webhook delivery attempt returned no row");
    }

    return updated;
  }

  /**
   * Resolves the organization a workspace belongs to, for the audit rows'
   * tenant scope. Returns null when the workspace does not exist.
   */
  private async getWorkspaceOrganizationId(workspaceId: string) {
    const [workspace] = await this.db
      .select({ organizationId: workspaces.organizationId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    return workspace?.organizationId ?? null;
  }

  /**
   * Snapshot label for the audit row; survives later user renames/deletes.
   */
  private async getActorLabel(userId: string) {
    const { user: actor } = await new UsersService(this.db).getUserById({
      id: userId,
    });

    return actor?.name ?? "unknown user";
  }
}

export type {
  CreateWebhookSubscriptionInput,
  CreateWebhookSubscriptionProps,
  CreateWebhookSubscriptionResponse,
  UpdateWebhookSubscriptionInput,
  UpdateWebhookSubscriptionProps,
  WebhookSubscriptionResponse,
  GetWebhookSubscriptionsResponse,
  GetWebhookDeliveriesProps,
  GetWebhookDeliveriesResponse,
  RedeliverWebhookDeliveryProps,
  RedeliverWebhookDeliveryResponse,
  DueWebhookDelivery,
  WebhookDeliveryWithEvent,
};
export {
  createWebhookSubscriptionSchema,
  createWebhookSubscriptionResponseSchema,
  updateWebhookSubscriptionSchema,
  webhookSubscriptionResponseSchema,
  getWebhookSubscriptionsResponseSchema,
  getWebhookDeliveriesResponseSchema,
  webhookDeliveryWithEventSchema,
  redeliverWebhookDeliveryResponseSchema,
  webhookDeliveryBackoffMs,
  maxWebhookDeliveryAttempts,
  WebhooksService,
};
