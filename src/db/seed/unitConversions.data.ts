/**
 * Systematic unit conversion seed data.
 *
 * The ledger normalizes movement quantities to the ingredient's base unit
 * (`gram` | `ml` | `each`) at write time, through exact-direction rows only —
 * the inverse of a declared row is never assumed. So every seed row declares
 * `from_unit -> base unit`, which is the direction the unit-math helpers
 * (`convertQuantityToBase`) actually query. Cross-family pairs (gram -> ml)
 * are density-dependent and intentionally absent.
 *
 * Factors are pre-rounded to fit `numeric(18, 8)` exactly: what is written
 * here is what the database stores, with no silent rounding at insert time.
 */

type UnitConversionSeedRow = {
  fromUnit: string;
  toUnit: string;
  factor: number;
};

const ingredientBaseUnits = ["gram", "ml", "each"] as const;

/** Weight quantities recorded in a non-base unit -> gram. */
const weightToGram: UnitConversionSeedRow[] = [
  { fromUnit: "mg", toUnit: "gram", factor: 0.001 },
  { fromUnit: "g", toUnit: "gram", factor: 1 },
  { fromUnit: "kg", toUnit: "gram", factor: 1000 },
  { fromUnit: "t", toUnit: "gram", factor: 1000000 },
  { fromUnit: "oz", toUnit: "gram", factor: 28.34952313 },
  { fromUnit: "lb", toUnit: "gram", factor: 453.59237 },
];

/** Volume quantities recorded in a non-base unit -> ml. */
const volumeToMl: UnitConversionSeedRow[] = [
  { fromUnit: "cl", toUnit: "ml", factor: 10 },
  { fromUnit: "dl", toUnit: "ml", factor: 100 },
  { fromUnit: "l", toUnit: "ml", factor: 1000 },
  { fromUnit: "tsp", toUnit: "ml", factor: 4.92892159 },
  { fromUnit: "tbsp", toUnit: "ml", factor: 14.78676478 },
  { fromUnit: "floz", toUnit: "ml", factor: 29.57352956 },
  { fromUnit: "cup", toUnit: "ml", factor: 236.5882365 },
  { fromUnit: "pt", toUnit: "ml", factor: 473.176473 },
  { fromUnit: "qt", toUnit: "ml", factor: 946.352946 },
  { fromUnit: "gal", toUnit: "ml", factor: 3785.411784 },
];

/** Discrete counts recorded in a grouping unit -> each. */
const countToEach: UnitConversionSeedRow[] = [
  { fromUnit: "pair", toUnit: "each", factor: 2 },
  { fromUnit: "dozen", toUnit: "each", factor: 12 },
  { fromUnit: "gross", toUnit: "each", factor: 144 },
];

const unitConversionSeedFamilies = {
  weightToGram,
  volumeToMl,
  countToEach,
} as const;

const unitConversionSeedRows: UnitConversionSeedRow[] = [
  ...weightToGram,
  ...volumeToMl,
  ...countToEach,
];

export type { UnitConversionSeedRow };
export { ingredientBaseUnits, unitConversionSeedFamilies, unitConversionSeedRows };
