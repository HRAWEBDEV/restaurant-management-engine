import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DBExecutor } from "../../db/connect";
import { orders, type Order } from "../../db/schemas/orders";
import { checks, type Check } from "../../db/schemas/checks";
import { checkLineItems } from "../../db/schemas/checkLineItems";
import { orderLineItems } from "../../db/schemas/orderLineItems";
import { orderDiscounts } from "../../db/schemas/orderDiscounts";
import { computeTotals } from "./computeTotals";

type RecalculateResult = {
  order: Order;
  checks: Check[];
};

/**
 * Recomputes and snapshots the totals of an order and of every check on it
 * — the single write path for the money columns (docs/plan/04-orders.md:
 * totals are server-computed only). Runs INSIDE the caller's transaction so
 * the mutation and its totals commit atomically.
 *
 * Payable lines are the placed/fired ones (voided/comped contribute
 * nothing); order-level discounts apply to the order snapshot only, and
 * check-level discounts to their own check (distributing an order-level
 * discount across checks is Phase 6 settlement territory). Each check's
 * lines are resolved through `check_line_items`. `version` is written with
 * the totals — the caller supplies the mutation's next version.
 */
async function recalculateOrderTotals(
  tx: DBExecutor,
  orderId: string,
  version: number,
): Promise<RecalculateResult> {
  const [lineRows, checkRows, discountRows] = await Promise.all([
    tx
      .select({
        line: orderLineItems,
        checkId: checkLineItems.checkId,
      })
      .from(orderLineItems)
      .leftJoin(checkLineItems, eq(checkLineItems.lineItemId, orderLineItems.id))
      .where(
        and(
          eq(orderLineItems.orderId, orderId),
          inArray(orderLineItems.status, ["placed", "fired"]),
        ),
      ),
    tx
      .select()
      .from(checks)
      .where(eq(checks.orderId, orderId))
      .orderBy(asc(checks.createdAt)),
    tx
      .select({
        orderId: orderDiscounts.orderId,
        checkId: orderDiscounts.checkId,
        type: orderDiscounts.type,
        value: orderDiscounts.value,
      })
      .from(orderDiscounts)
      .leftJoin(
        checks,
        and(eq(checks.id, orderDiscounts.checkId), eq(checks.orderId, orderId)),
      )
      .where(
        sql`(${orderDiscounts.orderId} = ${orderId}) or (${checks.orderId} = ${orderId})`,
      ),
  ]);

  const payableLines = lineRows.map((row) => ({
    unitPrice: row.line.unitPrice,
    quantity: row.line.quantity,
    taxRate: row.line.taxRate,
    checkId: row.checkId,
  }));

  const orderLevelDiscounts = discountRows
    .filter((discount) => discount.orderId === orderId)
    .map((discount) => ({ type: discount.type, value: discount.value }));

  const orderTotals = computeTotals(
    payableLines,
    orderLevelDiscounts,
    0, // service charge config arrives with Phase 6
  );

  const [order] = await tx
    .update(orders)
    .set({
      subtotal: orderTotals.subtotal,
      taxTotal: orderTotals.taxTotal,
      discountTotal: orderTotals.discountTotal,
      serviceTotal: orderTotals.serviceTotal,
      total: orderTotals.total,
      version,
    })
    .where(eq(orders.id, orderId))
    .returning();

  if (!order) {
    throw new Error("totals recalculation found no order row");
  }

  const updatedChecks: Check[] = [];

  for (const check of checkRows) {
    const checkTotals = computeTotals(
      payableLines.filter((line) => line.checkId === check.id),
      discountRows
        .filter((discount) => discount.checkId === check.id)
        .map((discount) => ({ type: discount.type, value: discount.value })),
      0,
    );

    const [updated] = await tx
      .update(checks)
      .set({
        subtotal: checkTotals.subtotal,
        taxTotal: checkTotals.taxTotal,
        discountTotal: checkTotals.discountTotal,
        serviceTotal: checkTotals.serviceTotal,
        total: checkTotals.total,
      })
      .where(eq(checks.id, check.id))
      .returning();

    if (!updated) {
      throw new Error("totals recalculation found no check row");
    }

    updatedChecks.push(updated);
  }

  return { order, checks: updatedChecks };
}

export type { RecalculateResult };
export { recalculateOrderTotals };
