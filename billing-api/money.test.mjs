import test from "node:test";
import assert from "node:assert/strict";
import { toMinorUnits, fromMinorUnits } from "./money.mjs";

test("MMK uses whole-Kyat units and half-up rounding", () => {
  assert.equal(toMinorUnits("125.49", "MMK"), 125);
  assert.equal(toMinorUnits("125.50", "MMK"), 126);
});

test("USD, THB and SGD use two decimal minor units", () => {
  for (const currency of ["USD", "THB", "SGD"]) {
    assert.equal(toMinorUnits("12.34", currency), 1234);
    assert.equal(fromMinorUnits(1234, currency), "12.34");
  }
});

test("minor-unit formatting preserves exact decimal representation", () => {
  assert.equal(fromMinorUnits(0, "MMK"), "0");
  assert.equal(fromMinorUnits(-1234, "USD"), "-12.34");
});

test("invalid currencies and unsafe values fail closed", () => {
  assert.throws(() => toMinorUnits("1", "EUR"), RangeError);
  assert.throws(() => toMinorUnits("1e3", "USD"), TypeError);
  assert.throws(() => fromMinorUnits(Number.MAX_SAFE_INTEGER + 1, "USD"), TypeError);
});
