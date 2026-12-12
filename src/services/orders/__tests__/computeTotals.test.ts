import { describe, expect, it } from "bun:test";
import {
  computeTotals,
  discountAmount,
  roundHalfEven,
  type TotalsDiscount,
  type TotalsLine,
} from "../computeTotals";

/**
 * Exhaustive golden tests for the money engine — the single place money
 * math lives. Integer minor units throughout; banker's rounding verified
 * against hand-computed values.
 */

function line(unitPrice: number, quantity = 1, taxRate = 0): TotalsLine {
  return { unitPrice, quantity, taxRate };
}

describe("roundHalfEven", () => {
  it("rounds down below the tie", () => {
    expect(roundHalfEven(1049, 1000)).toBe(1); // 1.049 -> 1
    expect(roundHalfEven(1499, 1000)).toBe(1); // 1.499 -> 1
  });

  it("rounds up above the tie", () => {
    expect(roundHalfEven(1501, 1000)).toBe(2); // 1.501 -> 2
    expect(roundHalfEven(1999, 1000)).toBe(2); // 1.999 -> 2
  });

  it("rounds exact ties to the even neighbor", () => {
    expect(roundHalfEven(1, 2)).toBe(0); // 0.5 -> 0
    expect(roundHalfEven(3, 2)).toBe(2); // 1.5 -> 2
    expect(roundHalfEven(5, 2)).toBe(2); // 2.5 -> 2
    expect(roundHalfEven(7, 2)).toBe(4); // 3.5 -> 4
    expect(roundHalfEven(2500, 1000)).toBe(2); // 2.5 -> 2
    expect(roundHalfEven(3500, 1000)).toBe(4); // 3.5 -> 4
  });

  it("handles zero and whole multiples", () => {
    expect(roundHalfEven(0, 10000)).toBe(0);
    expect(roundHalfEven(10000, 10000)).toBe(1);
    expect(roundHalfEven(999, 0)).toBe(0); // degenerate denominator
  });
});

describe("discountAmount", () => {
  it("computes a percent discount with banker's rounding", () => {
    // 10% of 1234 cents = 123.4 -> 123.
    expect(
      discountAmount({ type: "percent", value: 1000 }, 1234),
    ).toBe(123);
    // Tie: 10% of 1235 = 123.5 -> 124 (even).
    expect(
      discountAmount({ type: "percent", value: 1000 }, 1235),
    ).toBe(124);
  });

  it("caps percent discounts at the base", () => {
    // 150% of 500 -> capped at 500.
    expect(
      discountAmount({ type: "percent", value: 15000 }, 500),
    ).toBe(500);
  });

  it("caps amount discounts at the base and floors negatives", () => {
    expect(discountAmount({ type: "amount", value: 900 }, 500)).toBe(500);
    expect(discountAmount({ type: "amount", value: -300 }, 500)).toBe(0);
  });

  it("yields zero on an empty base", () => {
    expect(discountAmount({ type: "amount", value: 500 }, 0)).toBe(0);
    expect(discountAmount({ type: "percent", value: 1000 }, 0)).toBe(0);
  });
});

describe("computeTotals", () => {
  it("sums subtotals and skips tax when rates are zero", () => {
    const totals = computeTotals([line(500, 2), line(300)], []);

    expect(totals).toEqual({
      subtotal: 1300,
      taxTotal: 0,
      discountTotal: 0,
      serviceTotal: 0,
      total: 1300,
    });
  });

  it("taxes each line on its pre-discount amount with banker's rounding", () => {
    // Line A: 1234 x 1 at 825bp -> 1234 * 825 / 10000 = 101.805 -> 102.
    // Line B: 1235 x 1 at 825bp -> 1235 * 825 / 10000 = 101.8875 -> 102.
    // Line C: 235 x 1 at 825bp -> 19.3875 -> 19.
    const totals = computeTotals(
      [line(1234, 1, 825), line(1235, 1, 825), line(235, 1, 825)],
      [],
    );

    expect(totals.subtotal).toBe(2704);
    expect(totals.taxTotal).toBe(102 + 102 + 19);
    expect(totals.total).toBe(2704 + 223);
  });

  it("applies an amount discount capped at the subtotal", () => {
    // 500 - 700(cap 500) = 0; tax on pre-discount lines still applies.
    const totals = computeTotals([line(500, 1, 1000)], [
      { type: "amount", value: 700 },
    ]);

    // tax: 500 * 1000 / 10000 = 50.
    expect(totals.subtotal).toBe(500);
    expect(totals.discountTotal).toBe(500);
    expect(totals.taxTotal).toBe(50);
    expect(totals.total).toBe(0 + 50);
  });

  it("applies a percent discount with banker's rounding", () => {
    // 1000 x 10% (1000bp) = 100; 1005 x 10% = 100.5 -> 100 (tie to even).
    const even = computeTotals([line(1000, 1, 0)], [
      { type: "percent", value: 1000 },
    ]);
    expect(even.discountTotal).toBe(100);

    const tie = computeTotals([line(1005, 1, 0)], [
      { type: "percent", value: 1000 },
    ]);
    expect(tie.discountTotal).toBe(100);

    const oddTie = computeTotals([line(1050, 1, 0)], [
      { type: "percent", value: 1000 },
    ]);
    // 1050 x 1000 / 10000 = 105 exactly.
    expect(oddTie.discountTotal).toBe(105);
  });

  it("sums multiple discounts but never beyond the subtotal", () => {
    const discounts: TotalsDiscount[] = [
      { type: "percent", value: 2000 },
      { type: "amount", value: 400 },
    ];
    // base 1000: 20% = 200 + 400 = 600.
    const totals = computeTotals([line(1000)], discounts);
    expect(totals.discountTotal).toBe(600);
    expect(totals.total).toBe(400);

    // A second oversized discount clamps the combined total at the base.
    const oversized = computeTotals([line(1000)], [
      ...discounts,
      { type: "amount", value: 999999 },
    ]);
    expect(oversized.discountTotal).toBe(1000);
    expect(oversized.total).toBe(0);
  });

  it("applies the service charge to the discounted base", () => {
    // subtotal 2000, 10% discount -> 1800; 500bp service on 1800 = 90.
    const totals = computeTotals(
      [line(1000, 2)],
      [{ type: "percent", value: 1000 }],
      500,
    );

    expect(totals.subtotal).toBe(2000);
    expect(totals.discountTotal).toBe(200);
    expect(totals.serviceTotal).toBe(90);
    expect(totals.total).toBe(1890);
  });

  it("handles the zero-order snapshot", () => {
    expect(computeTotals([], [{ type: "amount", value: 500 }])).toEqual({
      subtotal: 0,
      taxTotal: 0,
      discountTotal: 0,
      serviceTotal: 0,
      total: 0,
    });
  });

  it("keeps everything integral for large orders", () => {
    const lines: TotalsLine[] = [
      line(1899, 3, 825),
      line(2450, 2, 825),
      line(275, 5, 0),
    ];
    const totals = computeTotals(lines, [
      { type: "percent", value: 500 },
    ]);

    // subtotal: 1899*3 + 2450*2 + 275*5 = 5697 + 4900 + 1375 = 11972
    expect(totals.subtotal).toBe(11972);
    // tax: 5697*825/10000 = 470.0025 -> 470; 4900*825/10000 = 404.25 -> 404
    expect(totals.taxTotal).toBe(470 + 404);
    // discount: 5% of 11972 = 598.6 -> 599
    expect(totals.discountTotal).toBe(599);
    expect(totals.total).toBe(11972 - 599 + 874);
  });
});
