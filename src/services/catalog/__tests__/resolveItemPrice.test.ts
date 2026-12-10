import { describe, expect, it } from "bun:test";
import { resolveItemPrice } from "../resolveItemPrice";

const item = { basePrice: 1250 };

describe("resolveItemPrice", () => {
  it("resolves to the base price with no variant and no modifiers", () => {
    expect(resolveItemPrice(item, null, [])).toBe(1250);
  });

  it("applies the variant delta first", () => {
    expect(resolveItemPrice(item, { priceDelta: 200 }, [])).toBe(1450);
    expect(resolveItemPrice(item, { priceDelta: -250 }, [])).toBe(1000);
  });

  it("applies modifier deltas after the variant delta", () => {
    const price = resolveItemPrice(item, { priceDelta: 200 }, [
      { priceDelta: 100 },
      { priceDelta: -50 },
    ]);

    expect(price).toBe(1500);
  });

  it("applies modifiers without a variant", () => {
    const price = resolveItemPrice(item, null, [
      { priceDelta: 100 },
      { priceDelta: 100 },
    ]);

    expect(price).toBe(1450);
  });

  it("sums negative modifier deltas (removals can cost less)", () => {
    const price = resolveItemPrice(item, null, [{ priceDelta: -50 }]);

    expect(price).toBe(1200);
  });

  it("clamps the resolved price to zero, never below", () => {
    // -300 variant plus -1000 modifier on a 1250 base.
    expect(
      resolveItemPrice(item, { priceDelta: -300 }, [{ priceDelta: -1000 }]),
    ).toBe(0);
  });

  it("clamps to zero exactly at the boundary", () => {
    expect(
      resolveItemPrice({ basePrice: 300 }, { priceDelta: -300 }, []),
    ).toBe(0);
  });

  it("never modifies the inputs (pure resolution)", () => {
    const variant = { priceDelta: 5 };
    const modifiers = [{ priceDelta: 5 }];
    const frozenItem = { basePrice: 100 };

    const price = resolveItemPrice(frozenItem, variant, modifiers);

    expect(price).toBe(110);
    expect(frozenItem.basePrice).toBe(100);
    expect(variant.priceDelta).toBe(5);
    expect(modifiers[0]?.priceDelta).toBe(5);
  });
});
