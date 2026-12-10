import { db } from "../db/connect";
import { WebhooksService, type DueWebhookDelivery } from "../services/webhooksService";
import { toDomainEventEnvelope } from "./eventEnvelope";
import { logger, toError } from "../utils/logger";
import { signWebhookPayload } from "../utils/webhookSecrets";

const deliveryBatchSize = 50;
const deliveryRequestTimeoutMs = 10_000;
const defaultPollIntervalMs = 5_000;

type WebhookDeliveryOutcome = {
  ok: boolean;
  status: number | null;
  error?: string;
};

/**
 * Transport the worker POSTs through — injectable so tests stub the HTTP
 * side and assert on the exact request (url, body, signature).
 */
type WebhookTransport = (
  url: string,
  body: string,
  signature: string,
) => Promise<WebhookDeliveryOutcome>;

const fetchWebhookTransport: WebhookTransport = async (
  url,
  body,
  signature,
) => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-rm-signature": signature,
    },
    body,
    signal: AbortSignal.timeout(deliveryRequestTimeoutMs),
  });

  return { ok: response.ok, status: response.status };
};

/**
 * The table-driven delivery worker (no external queue): each tick claims
 * due pending `webhook_deliveries` rows, POSTs each event's envelope to the
 * subscription's url with the `X-RM-Signature` header
 * (`t=<unix>,v1=<hmac-sha256>` over `timestamp.body`, signed with the
 * subscription's secret decrypted in memory), and records the attempt
 * outcome. 2xx marks the row delivered; anything else schedules the next
 * attempt on the backoff ladder, dead-lettering after 5 tries.
 *
 * Start/stop wire into src/index.ts; `triggerWebhookDeliveryWorker` is the
 * post-commit low-latency path the enqueue subscriber calls. Ticks are
 * serialized by the `running` flag, so a slow batch never piles up.
 */
class WebhookDeliveryWorker {
  private running = false;

  constructor(
    private readonly transport: WebhookTransport = fetchWebhookTransport,
  ) {}

  /** One poll round; returns how many due deliveries were processed. */
  async tick(): Promise<number> {
    if (this.running) {
      return 0;
    }
    this.running = true;

    try {
      const service = new WebhooksService(db);
      const due = await service.claimDueDeliveries({
        now: new Date(),
        limit: deliveryBatchSize,
      });

      for (const item of due) {
        await this.deliver(service, item);
      }

      return due.length;
    } finally {
      this.running = false;
    }
  }

  private async deliver(
    service: WebhooksService,
    item: DueWebhookDelivery,
  ): Promise<void> {
    const body = JSON.stringify(toDomainEventEnvelope(item.event));
    const signature = signWebhookPayload(item.secret, body);

    let outcome: WebhookDeliveryOutcome;
    try {
      outcome = await this.transport(item.subscription.url, body, signature);
    } catch (err) {
      outcome = { ok: false, status: null, error: toError(err).message };
    }

    await service.recordWebhookDeliveryAttempt({
      deliveryId: item.delivery.id,
      success: outcome.ok,
      responseCode: outcome.status,
      error: outcome.error ?? null,
    });
  }
}

let worker: WebhookDeliveryWorker | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

function getWebhookDeliveryWorker(): WebhookDeliveryWorker {
  worker ??= new WebhookDeliveryWorker();
  return worker;
}

/** Starts the ~5s due-delivery poll; the trigger path covers latency. */
function startWebhookDeliveryWorker(intervalMs = defaultPollIntervalMs) {
  if (pollTimer) {
    return;
  }
  pollTimer = setInterval(() => {
    void getWebhookDeliveryWorker().tick().catch((err: unknown) => {
      logger.error({ err: toError(err) }, "webhook delivery poll failed");
    });
  }, intervalMs);
}

function stopWebhookDeliveryWorker() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/**
 * Immediate round for freshly enqueued deliveries — the post-commit bus
 * calls this so deliveries start right away instead of waiting for a poll.
 */
function triggerWebhookDeliveryWorker() {
  void getWebhookDeliveryWorker().tick().catch((err: unknown) => {
    logger.error({ err: toError(err) }, "webhook delivery trigger failed");
  });
}

export type { WebhookTransport, WebhookDeliveryOutcome };
export {
  WebhookDeliveryWorker,
  startWebhookDeliveryWorker,
  stopWebhookDeliveryWorker,
  triggerWebhookDeliveryWorker,
};
