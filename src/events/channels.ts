import { subscribeToEventBus } from "./bus";
import { fanoutDomainEvent } from "./sseRegistry";
import { enqueueWebhookDeliveries } from "./webhookEnqueue";

let teardown: (() => void) | null = null;

/**
 * The channel consumers pulled forward from Phase 9: the post-commit bus
 * fans each committed event out to the SSE registry (live workspace
 * streams) and to the webhook enqueue (delivery rows + immediate worker
 * trigger).
 *
 * Registration is explicit and idempotent — src/index.ts calls it at
 * startup — so importing a bus consumer module never registers anything as
 * a side effect, and tests stay in control of who is subscribed.
 */
function registerChannelSubscribers() {
  if (teardown) {
    return;
  }

  const unsubscribers = [
    subscribeToEventBus(fanoutDomainEvent),
    subscribeToEventBus((event) => enqueueWebhookDeliveries(event)),
  ];

  teardown = () => {
    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
    teardown = null;
  };
}

function unregisterChannelSubscribers() {
  teardown?.();
}

export { registerChannelSubscribers, unregisterChannelSubscribers };
