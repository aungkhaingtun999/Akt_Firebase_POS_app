const CURRENCY_EXPONENTS = Object.freeze({ MMK: 0, USD: 2, THB: 2, SGD: 2 });

function parseDecimal(value) {
  const input = typeof value === "number" ? String(value) : value;
  if (typeof input !== "string" || !/^[+-]?\\d+(?:\\.\\d+)?$/.test(input)) {
    throw new TypeError("Amount must be a plain decimal number or decimal string.");
  }
  const negative = input.startsWith("-");
  const unsigned = input.replace(/^[+-]/, "");
  const [whole, fraction = ""] = unsigned.split(".");
  return { negative, whole, fraction };
}

/** Convert a major-unit amount to an integer minor-unit amount using half-up rounding. */
export function toMinorUnits(amount, currency) {
  const exponent = CURRENCY_EXPONENTS[currency];
  if (exponent === undefined) throw new RangeError("Unsupported billing currency.");
  const { negative, whole, fraction } = parseDecimal(amount);
  const kept = (fraction.slice(0, exponent) + "0".repeat(exponent)).slice(0, exponent);
  let minor = BigInt(whole) * (10n ** BigInt(exponent)) + BigInt(kept || "0");
  if (fraction.length > exponent && Number(fraction[exponent]) >= 5) minor += 1n;
  if (negative) minor = -minor;
  const result = Number(minor);
  if (!Number.isSafeInteger(result)) throw new RangeError("Amount exceeds the safe integer range.");
  return result;
}

/** Format integer minor units as an exact major-unit decimal string. */
export function fromMinorUnits(minorUnits, currency) {
  const exponent = CURRENCY_EXPONENTS[currency];
  if (exponent === undefined) throw new RangeError("Unsupported billing currency.");
  if (!Number.isSafeInteger(minorUnits)) throw new TypeError("Minor units must be a safe integer.");
  const negative = minorUnits < 0;
  const absolute = BigInt(Math.abs(minorUnits));
  const scale = 10n ** BigInt(exponent);
  const whole = absolute / scale;
  const fraction = exponent ? "." + String(absolute % scale).padStart(exponent, "0") : "";
  return (negative ? "-" : "") + String(whole) + fraction;
}

export const BILLING_CURRENCY_EXPONENTS = CURRENCY_EXPONENTS;
