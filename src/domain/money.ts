/**
 * Typed decimal money. Money is always a string of decimal digits with an
 * optional fractional part (no exponent, no thousands separators, no
 * currency symbol); the currency is carried separately. Arithmetic uses
 * decimal.js with a fixed scale so results are exact and deterministic.
 */

import { Decimal } from "decimal.js";

export const MONEY_SCALE = 2;

Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_UP });

/**
 * Dedicated Decimal constructor for money arithmetic. The documented
 * global precision is 28, but accepted values must never be silently
 * rounded, so money operations run at a far higher precision and rely on
 * MAX_MONEY_INTEGER_DIGITS to keep magnitudes bounded.
 */
const ExactDecimal = Decimal.clone({ precision: 1_000_000, rounding: Decimal.ROUND_HALF_UP });

/**
 * Maximum integer digits accepted for a money value. With MONEY_SCALE 2,
 * a sum or difference of two such values has at most 26 integer digits
 * plus 2 fractional digits = exactly 28 significant digits, which is the
 * documented Decimal precision. Anything larger would round silently.
 */
export const MAX_MONEY_INTEGER_DIGITS = 25;

export class MoneyBoundError extends Error {
  constructor(intDigits: number) {
    super(
      `money value has ${intDigits} integer digits; maximum accepted is ` +
        `${MAX_MONEY_INTEGER_DIGITS} (bound for exact ${MONEY_SCALE}-decimal arithmetic ` +
        `under Decimal precision 28)`,
    );
    this.name = "MoneyBoundError";
  }
}

/**
 * Refuse money values whose integer-digit count exceeds the exactness
 * bound. Called on every operand before add/subtract/invariant operations.
 */
function assertMoneyWithinBound(value: string): void {
  const unsigned = value.startsWith("-") ? value.slice(1) : value;
  // MONEY_PATTERN guarantees a non-empty integer part before any ".",
  // so index 0 of the split is always a present string.
  const intPart = unsigned.split(".")[0]!;
  const intDigits = intPart.replace(/^0+(?=\d)/, "").length;
  if (intDigits > MAX_MONEY_INTEGER_DIGITS) {
    throw new MoneyBoundError(intDigits);
  }
}

export type MoneyString = string & { readonly __brand: unique symbol };

const MONEY_PATTERN = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/;

export function isMoneyString(value: string): value is MoneyString {
  return MONEY_PATTERN.test(value);
}

export function assertMoneyString(value: string): MoneyString {
  if (!isMoneyString(value)) {
    throw new Error(
      `Invalid money string: ${JSON.stringify(value)}; expected decimal digits with at most ${MONEY_SCALE} fractional places`,
    );
  }
  return value as MoneyString;
}

export function toDecimal(value: MoneyString): Decimal {
  return new Decimal(value);
}

export function fromDecimal(value: Decimal): MoneyString {
  const fixed = value.toFixed(MONEY_SCALE);
  // Exactness guard: a value with more fractional places than MONEY_SCALE
  // cannot be canonicalized without rounding; refuse rather than round.
  if (value.decimalPlaces() > MONEY_SCALE) {
    throw new Error(
      `money result would require rounding under Decimal precision 28; refusing ` +
        `(${value.toFixed()} has more than ${MONEY_SCALE} fractional places)`,
    );
  }
  const normalized = fixed === "0.00" || fixed === "-0.00" ? "0" : fixed;
  return assertMoneyString(normalized);
}

export interface Money {
  readonly currency: string;
  readonly amount: MoneyString;
}

export function money(amount: string, currency = "USD"): Money {
  return { currency: currency.toUpperCase(), amount: assertMoneyString(amount) };
}

function requireSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new Error(`Currency mismatch: ${a.currency} vs ${b.currency}; refusing to combine`);
  }
}

export function addMoney(a: Money, b: Money): Money {
  requireSameCurrency(a, b);
  assertMoneyWithinBound(a.amount);
  assertMoneyWithinBound(b.amount);
  return {
    currency: a.currency,
    amount: fromDecimal(new ExactDecimal(a.amount).plus(new ExactDecimal(b.amount))),
  };
}

export function subtractMoney(a: Money, b: Money): Money {
  requireSameCurrency(a, b);
  assertMoneyWithinBound(a.amount);
  assertMoneyWithinBound(b.amount);
  return {
    currency: a.currency,
    amount: fromDecimal(new ExactDecimal(a.amount).minus(new ExactDecimal(b.amount))),
  };
}

export function isZeroMoney(m: Money): boolean {
  return toDecimal(m.amount).isZero();
}

export function isNegativeMoney(m: Money): boolean {
  return toDecimal(m.amount).isNegative();
}

/**
 * Reconciliation invariant: two money collections balance when their sums
 * are exactly equal (same currency, exact decimal comparison, no epsilon).
 */
export function balancesEqual(a: Money, b: Money): boolean {
  requireSameCurrency(a, b);
  assertMoneyWithinBound(a.amount);
  assertMoneyWithinBound(b.amount);
  return new ExactDecimal(a.amount).eq(new ExactDecimal(b.amount));
}
