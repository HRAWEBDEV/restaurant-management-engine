import { subscribeToEventBus } from "./bus";
import { fanoutDomainEvent } from "./sseRegistry";
import { enqueueWebhookDeliveries } from "./webhookEnqueue";
import { registerDepletionSubscriber } from "./depletionSubscriber";
import { registerKitchenSubscriber } from "./subscribers/kitchen";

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

  // The depletion subscriber keeps its own idempotent registration
  // (it filters event types internally and never unsubscribes — it is a
  // permanent domain consumer, not a channel to tear down). The kitchen
  // subscriber works the same way: fired courses become routed tickets and
  // line voids propagate (docs/plan/05-kitchen.md).
  registerDepletionSubscriber();
  registerKitchenSubscriber();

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
