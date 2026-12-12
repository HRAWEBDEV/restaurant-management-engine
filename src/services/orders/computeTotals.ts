/**
 * The single place money math lives (docs/plan/04-orders.md § Invariants).
 * Pure by design — no db, no clock — so it is exhaustively unit-tested and
 * every caller (order totals, check totals) gets identical arithmetic.
 *
 * Rules (decided once, documented in docs/plan/04-orders.md):
 * - Integer minor units throughout; never decimals.
 * - `subtotal` is the sum over the payable lines the caller passes
 *   (voided/comped lines never reach this function).
 * - Tax is computed per line, on the line's pre-discount amount, with
 *   banker's rounding (round half to even) — `roundHalfEven` below.
 * - Discounts are capped at the scope's subtotal (a discount can never
 *   push the payable base below zero).
 * - Service charge is a basis-point rate applied to
 *   `subtotal - discountTotal`, banker's rounded. The workspace config
 *   column arrives with Phase 6; until then callers pass 0.
 * - `total = subtotal - discountTotal + taxTotal + serviceTotal`.
 */

type TotalsLine = {
  /** The fully resolved per-unit price snapshot, minor units. */
  unitPrice: number;
  quantity: number;
  /** Tax class rate snapshot in basis points (825 = 8.25%). */
  taxRate: number;
};

type TotalsDiscount = {
  type: "percent" | "amount";
  /** percent: basis points; amount: minor units. */
  value: number;
};

type Totals = {
  subtotal: number;
  taxTotal: number;
  discountTotal: number;
  serviceTotal: number;
  total: number;
};

/**
 * Banker's rounding of `numerator / denominator` to the nearest integer:
 * ties round to the even neighbor. Both inputs are non-negative integers.
 * Exact integer math — no float intermediates.
 */
function roundHalfEven(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 0;
  }

  const quotient = Math.floor(numerator / denominator);
  const remainder = numerator - quotient * denominator;
  const twice = remainder * 2;

  if (twice > denominator) {
    return quotient + 1;
  }

  if (twice < denominator) {
    return quotient;
  }

  // Exact tie: round to even.
  return quotient % 2 === 0 ? quotient : quotient + 1;
}

/**
 * The capped discount contribution of one discount against a base: a
 * percent discount is banker's-rounded from basis points, an amount
 * discount is the literal minor units — both clamped to [0, base].
 */
function discountAmount(discount: TotalsDiscount, base: number): number {
  if (base <= 0) {
    return 0;
  }

  const raw =
    discount.type === "percent"
      ? roundHalfEven(base * Math.max(discount.value, 0), 10000)
      : Math.max(discount.value, 0);

  return Math.min(raw, base);
}

/**
 * Computes the totals snapshot for the given payable lines and discounts.
 * Lines must already be filtered to payable statuses by the caller.
 */
function computeTotals(
  lines: readonly TotalsLine[],
  discounts: readonly TotalsDiscount[],
  serviceChargeBp = 0,
): Totals {
  let subtotal = 0;
  let taxTotal = 0;

  for (const line of lines) {
    const lineAmount = line.unitPrice * line.quantity;
    subtotal += lineAmount;
    taxTotal += roundHalfEven(lineAmount * line.taxRate, 10000);
  }

  let discountSum = 0;
  for (const discount of discounts) {
    discountSum += discountAmount(discount, subtotal);
  }
  // The combined discounts can never push the payable base below zero.
  const discountTotal = Math.min(discountSum, subtotal);

  const serviceTotal = roundHalfEven(
    (subtotal - discountTotal) * Math.max(serviceChargeBp, 0),
    10000,
  );

  const total = subtotal - discountTotal + taxTotal + serviceTotal;

  return {
    subtotal,
    taxTotal,
    discountTotal,
    serviceTotal,
    total: Math.max(total, 0),
  };
}

export { computeTotals, roundHalfEven, discountAmount };
export type { TotalsLine, TotalsDiscount, Totals };
