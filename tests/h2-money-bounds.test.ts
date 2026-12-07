import { describe, expect, it } from "vitest";
import {
  MAX_MONEY_INTEGER_DIGITS,
  addMoney,
  balancesEqual,
  money,
  subtractMoney,
} from "../src/domain/money.js";
import { assertMoneyInvariant, moneyAdd, moneySubtract } from "../src/runtime/capabilities.js";

/** 25 nines: the largest integer-digit magnitude accepted. */
const MAX_INT = "9".repeat(MAX_MONEY_INTEGER_DIGITS);
/** One integer digit over the bound. */
const OVER_INT = "1".repeat(MAX_MONEY_INTEGER_DIGITS + 1);

describe("H2: money magnitudes are bounded for exact two-decimal arithmetic", () => {
  it("exports a bound of 25 integer digits (26 + 2 fraction = Decimal precision 28)", () => {
    expect(MAX_MONEY_INTEGER_DIGITS).toBe(25);
  });

  it("adds exactly at the boundary (25 integer digits)", () => {
    const sum = addMoney(money(`${MAX_INT}.99`), money("0.01"));
    // 25 nines + 0.01 = 10^25 exactly: 1 followed by 25 zeros (26 integer
    // digits).
    expect(sum.amount).toBe("10000000000000000000000000.00");
    // The exact sum has 26 integer digits (28 significant digits = the
    // documented precision), so it is out of bounds for FURTHER operations.
    expect(() => addMoney(sum, money("1.00"))).toThrow(/integer digits/);
    expect(balancesEqual(money(`${MAX_INT}.00`), money(`${MAX_INT}.00`))).toBe(true);
  });

  it("subtracts exactly at the boundary", () => {
    expect(subtractMoney(money(`${MAX_INT}.99`), money("0.01")).amount).toBe(
      "9999999999999999999999999.98",
    );
    // An exact 26-integer-digit result is produced without rounding...
    expect(subtractMoney(money(`${MAX_INT}.99`), money("-0.01")).amount).toBe(
      "10000000000000000000000000.00",
    );
    // ...but cannot then be used as an operand.
    expect(() =>
      subtractMoney(money(`${MAX_INT}.99`), money("10000000000000000000000000.00")),
    ).toThrow(/integer digits/);
  });

  it("rejects addMoney operands above the bound instead of rounding", () => {
    expect(() => addMoney(money(`${OVER_INT}.00`), money("0.01"))).toThrow(/integer digits/);
    expect(() => addMoney(money("0.01"), money(`-${OVER_INT}.00`))).toThrow(/integer digits/);
  });

  it("rejects subtractMoney operands above the bound", () => {
    expect(() => subtractMoney(money(`${OVER_INT}.00`), money("1.00"))).toThrow(/integer digits/);
  });

  it("rejects balancesEqual operands above the bound", () => {
    expect(() => balancesEqual(money(`${OVER_INT}.00`), money(`${OVER_INT}.00`))).toThrow(
      /integer digits/,
    );
  });

  it("capability moneyAdd/moneySubtract accept the boundary and refuse beyond it", () => {
    const sum = moneyAdd(`${MAX_INT}.99`, "0.01");
    // The exact 26-integer-digit result is invalid as a LATER OPERAND, so
    // feeding it back into an invariant check (or any operation) is refused.
    expect(() => assertMoneyInvariant([`${MAX_INT}.99`, "0.01"], sum)).toThrow(/integer digits/);
    const diff = moneySubtract(`${MAX_INT}.99`, "0.01");
    // The 25-integer-digit difference is a valid operand; the invariant
    // round-trips it exactly: diff + 0.01 = MAX_INT.99.
    assertMoneyInvariant([diff, "0.01"], `${MAX_INT}.99`);
    expect(() => moneyAdd(`${OVER_INT}.00`, "0.01")).toThrow(/integer digits/);
    expect(() => moneySubtract(`${OVER_INT}.00`, "0.01")).toThrow(/integer digits/);
  });

  it("capability invariant validates every part and the total against the bound", () => {
    expect(() => assertMoneyInvariant(["1.00", `${OVER_INT}.00`], `${OVER_INT}.00`)).toThrow(
      /integer digits/,
    );
    expect(() => assertMoneyInvariant(["1.00", "1.00"], `${OVER_INT}.00`)).toThrow(
      /integer digits/,
    );
  });

  it("still rejects structurally invalid money before the bound check", () => {
    expect(() => addMoney(money("1.234"), money("1.00"))).toThrow(/Invalid money string/);
    expect(() => moneyAdd("abc", "1.00")).toThrow(/must be a decimal string/);
  });

  it("runtime money capabilities reject more than two fractional digits", () => {
    expect(() => moneyAdd("1.234", "1.00")).toThrow(/must be a decimal string/);
    expect(() => moneyAdd("1.00", "0.001")).toThrow(/must be a decimal string/);
    expect(() => moneySubtract("1.23456", "1.00")).toThrow(/must be a decimal string/);
    expect(() => assertMoneyInvariant(["0.123", "1.00"], "1.123")).toThrow(
      /must be a decimal string/,
    );
  });

  it("runtime money capabilities share domain structural semantics exactly", () => {
    // Leading zeros, plus signs, exponent and separator forms are all
    // refused, matching isMoneyString.
    for (const bad of ["01.00", "+1.00", "1.0e2", "1,000.00", "", "1.", ".5", "-.5"]) {
      expect(() => moneyAdd(bad, "1.00"), `operand ${JSON.stringify(bad)}`).toThrow(
        /must be a decimal string/,
      );
    }
    // The same literals are refused by the domain layer too.
    for (const bad of ["01.00", "+1.00", "1.0e2", "1,000.00", "", "1.", ".5", "-.5"]) {
      expect(() => addMoney(money(bad), money("1.00")), `domain ${JSON.stringify(bad)}`).toThrow(
        /Invalid money string/,
      );
    }
  });

  it("runtime money operations stay exact and canonical at low magnitudes", () => {
    expect(moneyAdd("0.1", "0.2")).toBe("0.3");
    expect(moneySubtract("0.1", "0.2")).toBe("-0.1");
    expect(moneyAdd("-0.10", "0.10")).toBe("0");
    // Two-decimal operands keep results at two fractional digits at most;
    // a 26-integer-digit result is returnable but never an operand.
    const sum = moneyAdd(`${MAX_INT}.99`, "0.01");
    expect(() => moneySubtract(sum, "0.01")).toThrow(/integer digits/);
  });
});
