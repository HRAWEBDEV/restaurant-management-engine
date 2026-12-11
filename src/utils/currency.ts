/**
 * ISO-4217 currency minor-unit (exponent) metadata.
 *
 * Money is stored and transported as integer minor units; the exponent says
 * how many minor units one major unit has (USD 100, JPY 1, BHD 1000). The
 * server never converts amounts — clients use this to render (`1250` ->
 * "12.50") and to scale cashier input before sending.
 *
 * Currencies not listed default to 2 decimals. IRR (and ISK) are listed as 0
 * following practical usage: the rial's theoretical dinar subunit is unused
 * in circulation.
 */
const DEFAULT_CURRENCY_MINOR_UNITS = 2;

const CURRENCY_MINOR_UNITS: Record<string, number> = {
  // Three-decimal currencies.
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  // Four-decimal currencies.
  CLF: 4,
  UYW: 4,
  // Zero-decimal currencies.
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  IRR: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
};

/**
 * The currency's minor-unit exponent: how many minor units one major unit
 * holds. Unknown codes fall back to 2 decimals, the ISO-4217 default.
 */
function currencyMinorUnits(currency: string): number {
  return (
    CURRENCY_MINOR_UNITS[currency.toUpperCase()] ?? DEFAULT_CURRENCY_MINOR_UNITS
  );
}

/**
 * Attaches the derived `minorUnits` field to a row carrying a `currency`
 * code (workspace rows, menu snapshots), so responses can ship the exponent
 * next to the currency they describe.
 */
function withCurrencyMinorUnits<T extends { currency: string }>(row: T) {
  return { ...row, minorUnits: currencyMinorUnits(row.currency) };
}

export { DEFAULT_CURRENCY_MINOR_UNITS, currencyMinorUnits, withCurrencyMinorUnits };
