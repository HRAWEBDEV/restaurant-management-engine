import type { DomainEvent } from "../db/schemas/domainEvents";
import { db } from "../db/connect";
import { WebhooksService } from "../services/webhooksService";
import { triggerWebhookDeliveryWorker } from "./webhookDeliveryWorker";

/**
 * Post-commit bus subscriber: for every committed event, one pending
 * `webhook_deliveries` row appears per matching active subscription
 * (workspace-scoped, event-type filtered, empty filter = all), then the
 * delivery worker fires immediately for low latency. The bus guarantees a
 * failure here is logged and never fails the domain mutation.
 */
async function enqueueWebhookDeliveries(event: DomainEvent): Promise<void> {
  const inserted = await new WebhooksService(
    db,
  ).enqueueDeliveriesForEvent(event);

  if (inserted > 0) {
    triggerWebhookDeliveryWorker();
  }
}

export { enqueueWebhookDeliveries };
