import { describe, expect, it } from "bun:test";
import {
  currencyMinorUnits,
  withCurrencyMinorUnits,
} from "../currency";

describe("currencyMinorUnits", () => {
  it("defaults unknown and standard currencies to two decimals", () => {
    expect(currencyMinorUnits("USD")).toBe(2);
    expect(currencyMinorUnits("EUR")).toBe(2);
    expect(currencyMinorUnits("XXX")).toBe(2);
  });

  it("returns zero for zero-decimal currencies", () => {
    expect(currencyMinorUnits("IRR")).toBe(0);
    expect(currencyMinorUnits("JPY")).toBe(0);
    expect(currencyMinorUnits("KRW")).toBe(0);
    expect(currencyMinorUnits("VND")).toBe(0);
  });

  it("returns three for three-decimal currencies", () => {
    expect(currencyMinorUnits("BHD")).toBe(3);
    expect(currencyMinorUnits("KWD")).toBe(3);
    expect(currencyMinorUnits("OMR")).toBe(3);
  });

  it("is case-insensitive", () => {
    expect(currencyMinorUnits("irr")).toBe(0);
    expect(currencyMinorUnits("usd")).toBe(2);
  });
});

describe("withCurrencyMinorUnits", () => {
  it("attaches the exponent for the row's currency without mutating the row", () => {
    const row = { id: "w1", currency: "IRR" };

    const result = withCurrencyMinorUnits(row);

    expect(result).toEqual({ id: "w1", currency: "IRR", minorUnits: 0 });
    expect(row).toEqual({ id: "w1", currency: "IRR" });
  });
});
