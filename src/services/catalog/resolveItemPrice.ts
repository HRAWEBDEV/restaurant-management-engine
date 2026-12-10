/**
 * Deterministic server-side price resolution (docs/plan/01-catalog.md §
 * Invariants): the client never sends prices — it sends selections, and this
 * helper turns them into the number the order line stores. Resolution order
 * is variant delta first, then modifier deltas, all additive in integer minor
 * units; the result is clamped to >= 0 (a "no onions" -50 on a 300-cent item
 * with a -300 variant can never go negative).
 *
 * Pure by design — no db, no clock — so Phase 4 order validation reuses it
 * unchanged and the unit tests stay exhaustive.
 */

type PriceComponent = {
  priceDelta: number;
};

type ResolvableVariant = PriceComponent | null;

type ResolvableItem = {
  basePrice: number;
};

/**
 * Resolves the final price of an item selection: base price + the selected
 * variant's delta + the sum of the selected modifiers' deltas, clamped to
 * >= 0. Minor units throughout; never decimals.
 */
function resolveItemPrice(
  item: ResolvableItem,
  variant: ResolvableVariant,
  selectedModifiers: Array<PriceComponent>,
): number {
  let price = item.basePrice + (variant?.priceDelta ?? 0);

  for (const modifier of selectedModifiers) {
    price += modifier.priceDelta;
  }

  return Math.max(price, 0);
}

export { resolveItemPrice };
export type { PriceComponent, ResolvableVariant, ResolvableItem };
