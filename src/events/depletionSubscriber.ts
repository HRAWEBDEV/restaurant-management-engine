import { and, eq, isNull, inArray } from "drizzle-orm";
import type { DomainEvent } from "../db/schemas/domainEvents";
import { db } from "../db/connect";
import { orderLineItems } from "../db/schemas/orderLineItems";
import { orders } from "../db/schemas/orders";
import { recipes } from "../db/schemas/recipes";
import { recipeIngredients } from "../db/schemas/recipeIngredients";
import { stockMovements } from "../db/schemas/stockMovements";
import { dispatchDomainEvent, subscribeToEventBus } from "./bus";
import { InventoryMovementsService } from "../services/inventoryMovementsService";
import { logger, toError } from "../utils/logger";

/**
 * The inventory depletion subscriber (docs/plan/04-orders.md): Phase 4's
 * one touchpoint into Phase 2's stock ledger. It listens on the post-commit
 * bus for `order.course.fired` (dine-in items reached the kitchen — they
 * will be consumed) and for `order.placed` of takeaway/delivery orders
 * (the whole order depletes at placement), resolves each line's current
 * item-level recipe, and writes one `depletion` movement per recipe line
 * through `InventoryMovementsService.recordMovement`.
 *
 * Idempotency: a line item fires at most once, so the dedupe key is
 * derived from the LINE id (`order-line-depletion:<lineItemId>`, stored as
 * the movement's `source_id` together with `source_type = "order"`). A
 * replayed or duplicated event re-checks the ledger first and skips lines
 * whose depletion movements already exist. Recipe resolution uses the
 * item-level (variantless) current recipe — order lines snapshot the
 * variant name, not its id.
 *
 * Fire-and-forget like every channel consumer: failures are logged and
 * never fail the domain mutation.
 */

/**
 * A deterministic, collision-resistant uuid for a seed string — the
 * ledger's `source_id` is a uuid column, so the idempotency key has to be
 * one. Format follows uuid v5 conventions (version/variant bits) but the
 * bits come from sha-256.
 */
function deterministicUuid(seed: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(seed);
  const bytes = new Uint8Array(hasher.digest());

  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = Array.from(bytes.slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function depletionSourceId(lineItemId: string): string {
  return deterministicUuid(`order-line-depletion:${lineItemId}`);
}

/**
 * Depletes the recipe lines of one order line item, once. Returns quietly
 * when the item has no current item-level recipe (a sold item without a
 * BOM cannot deplete anything).
 */
async function depleteLine(props: {
  workspaceId: string;
  lineItemId: string;
  menuItemId: string;
  itemName: string;
  quantity: number;
}): Promise<void> {
  const [recipe] = await db
    .select()
    .from(recipes)
    .where(
      and(
        eq(recipes.menuItemId, props.menuItemId),
        isNull(recipes.variantId),
        eq(recipes.isCurrent, true),
      ),
    )
    .limit(1);

  if (!recipe || recipe.yieldQty <= 0) {
    return;
  }

  const bomLines = await db
    .select()
    .from(recipeIngredients)
    .where(eq(recipeIngredients.recipeId, recipe.id));

  if (bomLines.length === 0) {
    return;
  }

  const sourceId = depletionSourceId(props.lineItemId);
  const movements = new InventoryMovementsService(db);

  for (const bomLine of bomLines) {
    const [existing] = await db
      .select({ seq: stockMovements.seq })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.workspaceId, props.workspaceId),
          eq(stockMovements.sourceType, "order"),
          eq(stockMovements.sourceId, sourceId),
          eq(stockMovements.ingredientId, bomLine.ingredientId),
        ),
      )
      .limit(1);

    if (existing) {
      continue;
    }

    const quantity =
      (bomLine.quantity / recipe.yieldQty) *
      props.quantity *
      (1 + bomLine.wastePercent / 100);

    const { event } = await movements.recordMovement({
      workspaceId: props.workspaceId,
      ingredientId: bomLine.ingredientId,
      type: "depletion",
      quantity,
      unit: bomLine.unit,
      sourceType: "order",
      sourceId,
      actorUserId: null,
      reason: `order depletion: ${props.itemName} x${props.quantity}`,
    });

    // recordMovement commits its own transaction; the movement's event
    // dispatches immediately after.
    dispatchDomainEvent(event);
  }
}

async function handleOrderEvent(event: DomainEvent): Promise<void> {
  if (event.type === "order.course.fired") {
    const payload = event.payload as { orderId?: string };

    if (!payload.orderId) {
      return;
    }

    // Fired lines of the whole order; the per-line ledger check makes the
    // sweep idempotent (a line fired by an earlier course is already
    // depleted and skipped).
    const firedLines = await db
      .select()
      .from(orderLineItems)
      .where(
        and(
          eq(orderLineItems.orderId, payload.orderId),
          eq(orderLineItems.status, "fired"),
        ),
      );

    for (const line of firedLines) {
      await depleteLine({
        workspaceId: event.workspaceId,
        lineItemId: line.id,
        menuItemId: line.menuItemId,
        itemName: line.itemName,
        quantity: line.quantity,
      });
    }

    return;
  }

  if (event.type === "order.placed") {
    const payload = event.payload as { orderId?: string };

    if (!payload.orderId) {
      return;
    }

    const [order] = await db
      .select({ type: orders.type })
      .from(orders)
      .where(eq(orders.id, payload.orderId))
      .limit(1);

    // Dine-in depletion waits for the fire; off-premise orders deplete at
    // placement.
    if (!order || order.type === "dine_in") {
      return;
    }

    const payableLines = await db
      .select()
      .from(orderLineItems)
      .where(
        and(
          eq(orderLineItems.orderId, payload.orderId),
          inArray(orderLineItems.status, ["placed", "fired"]),
        ),
      );

    for (const line of payableLines) {
      await depleteLine({
        workspaceId: event.workspaceId,
        lineItemId: line.id,
        menuItemId: line.menuItemId,
        itemName: line.itemName,
        quantity: line.quantity,
      });
    }
  }
}

let registered = false;

/**
 * Registers the depletion subscriber on the post-commit bus. Idempotent;
 * called by src/events/channels.ts at startup (and by tests that need it).
 */
function registerDepletionSubscriber() {
  if (registered) {
    return;
  }

  registered = true;

  subscribeToEventBus((event) => {
    if (event.type !== "order.course.fired" && event.type !== "order.placed") {
      return;
    }

    void handleOrderEvent(event).catch((err: unknown) => {
      logger.error(
        { err: toError(err), eventSeq: event.seq },
        "order depletion subscriber failed",
      );
    });
  });
}

export { registerDepletionSubscriber, deterministicUuid, depletionSourceId };
