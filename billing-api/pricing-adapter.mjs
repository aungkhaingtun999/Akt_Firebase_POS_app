import { toMinorUnits, BILLING_CURRENCY_EXPONENTS } from "./money.mjs";

const CURRENCIES = Object.freeze(["MMK", "USD", "THB", "SGD"]);
const TIERS = Object.freeze(["free", "basic", "pro", "enterprise"]);
const STATUSES = Object.freeze(["draft", "impact_reviewed", "approved", "scheduled", "published", "archived"]);
const POLICIES = Object.freeze(["NEW_CUSTOMERS_ONLY", "EXISTING_AT_RENEWAL", "GRANDFATHER", "SCHEDULED"]);
const PLAN_IDS = Object.freeze({ free: "free", basic: "basic", pro: "pro", enterprise: "enterprise" });
const VERSION_KEYS = Object.freeze([
  "versionId", "versionNumber", "tier", "status", "label", "monthlyFees", "annualFees",
  "regionOverrides", "featureFlags", "commissionBps", "flatTxFeeMmk", "durationDays",
  "policy", "effectiveAtMs", "scheduledPublishAtMs", "impactReviewedAtMs",
  "impactReviewedBy", "impactSummary", "approvalRef", "approvedAtMs", "approvedBy",
  "changeSummary", "rollbackFromVersionId", "createdBy", "createdAtMs", "publishedAtMs",
  "publishedBy",
]);
const FLAG_KEYS = Object.freeze([
  "maxProducts", "maxUsers", "includedTxPerMonth", "fifoInventory", "makerChecker",
  "doubleEntryGl", "multiWarehouse", "customApiWebhooks", "ssoRetention", "prioritySupport",
]);
const IMPACT_REQUIRED = Object.freeze([
  "affectedTenantsCount", "grandfatheredTenantsCount", "currentMonthlyRevenueMmk",
  "projectedMonthlyRevenueMmk", "monthlyDeltaMmk", "monthlyDeltaPct",
]);
const IMPACT_OPTIONAL = Object.freeze([
  "currentCommissionRevenueMmk", "projectedCommissionRevenueMmk", "commissionDeltaMmk",
  "currentTotalRevenueMmk", "projectedTotalRevenueMmk",
]);

function fail(message) {
  throw new TypeError(`Invalid PricingPlanVersion: ${message}`);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, required, optional = [], label = "object") {
  if (!isRecord(value)) fail(`${label} must be an object`);
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail(`${label} is missing ${key}`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label} contains unsupported field ${key}`);
  }
}

function nonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") fail(`${label} must be a non-empty string`);
  return value;
}

function nullableString(value, label) {
  if (value !== null && typeof value !== "string") fail(`${label} must be a string or null`);
  return value;
}

function finiteNumber(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    fail(`${label} must be a finite number between ${min} and ${max}`);
  }
  if (integer && !Number.isSafeInteger(value)) fail(`${label} must be a safe integer`);
  return value;
}

function nullableTimestamp(value, label) {
  if (value === null) return null;
  return finiteNumber(value, label, { min: 0, integer: true });
}

function timestampIso(value, label) {
  finiteNumber(value, label, { min: 0, integer: true });
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) fail(`${label} is outside the supported date range`);
  return date.toISOString();
}

function validateCurrencyAmount(value, currency, label) {
  finiteNumber(value, label);
  const exponent = BILLING_CURRENCY_EXPONENTS[currency];
  const decimal = String(value);
  const fraction = decimal.includes(".") ? decimal.split(".")[1] : "";
  if (fraction.length > exponent) fail(`${label} has more than ${exponent} decimal places for ${currency}`);
  return toMinorUnits(decimal, currency);
}

function validateFeeMap(value, label) {
  exactKeys(value, CURRENCIES, [], label);
  const minor = {};
  for (const currency of CURRENCIES) {
    minor[currency] = validateCurrencyAmount(value[currency], currency, `${label}.${currency}`);
  }
  return minor;
}

function validateFlags(value) {
  exactKeys(value, FLAG_KEYS, [], "featureFlags");
  for (const key of ["maxProducts", "maxUsers", "includedTxPerMonth"]) {
    finiteNumber(value[key], `featureFlags.${key}`, { min: 0, integer: true });
  }
  for (const key of FLAG_KEYS.filter((item) => !["maxProducts", "maxUsers", "includedTxPerMonth"].includes(item))) {
    if (typeof value[key] !== "boolean") fail(`featureFlags.${key} must be boolean`);
  }
}

function validateImpact(value) {
  if (value === null) return;
  exactKeys(value, IMPACT_REQUIRED, IMPACT_OPTIONAL, "impactSummary");
  for (const key of [...IMPACT_REQUIRED, ...IMPACT_OPTIONAL]) {
    if (Object.hasOwn(value, key)) finiteNumber(value[key], `impactSummary.${key}`, { min: -Number.MAX_SAFE_INTEGER });
  }
}

function validateVersion(version) {
  exactKeys(version, VERSION_KEYS.filter((key) => key !== "publishedBy"), ["publishedBy"], "version");
  nonEmptyString(version.versionId, "versionId");
  finiteNumber(version.versionNumber, "versionNumber", { min: 1, integer: true });
  if (!TIERS.includes(version.tier)) fail("tier is unsupported");
  if (!STATUSES.includes(version.status)) fail("status is unsupported");
  nonEmptyString(version.label, "label");
  const monthlyMinor = validateFeeMap(version.monthlyFees, "monthlyFees");
  const annualMinor = validateFeeMap(version.annualFees, "annualFees");
  if (!Array.isArray(version.regionOverrides)) fail("regionOverrides must be an array");
  const seenRegions = new Set();
  for (const [index, region] of version.regionOverrides.entries()) {
    exactKeys(region, ["region", "currency", "monthlyFee", "annualFee", "commissionBps", "flatTxFee"], [], `regionOverrides[${index}]`);
    nonEmptyString(region.region, `regionOverrides[${index}].region`);
    if (!CURRENCIES.includes(region.currency)) fail(`regionOverrides[${index}].currency is unsupported`);
    const unique = `${region.region.trim().toUpperCase()}:${region.currency}`;
    if (seenRegions.has(unique)) fail(`duplicate region override ${unique}`);
    seenRegions.add(unique);
    validateCurrencyAmount(region.monthlyFee, region.currency, `regionOverrides[${index}].monthlyFee`);
    validateCurrencyAmount(region.annualFee, region.currency, `regionOverrides[${index}].annualFee`);
    finiteNumber(region.commissionBps, `regionOverrides[${index}].commissionBps`, { max: 10_000, integer: true });
    validateCurrencyAmount(region.flatTxFee, region.currency, `regionOverrides[${index}].flatTxFee`);
  }
  validateFlags(version.featureFlags);
  finiteNumber(version.commissionBps, "commissionBps", { max: 10_000, integer: true });
  finiteNumber(version.flatTxFeeMmk, "flatTxFeeMmk", { integer: true });
  finiteNumber(version.durationDays, "durationDays", { min: 1, max: 3_650, integer: true });
  if (!POLICIES.includes(version.policy)) fail("policy is unsupported");
  timestampIso(version.effectiveAtMs, "effectiveAtMs");
  nullableTimestamp(version.scheduledPublishAtMs, "scheduledPublishAtMs");
  nullableTimestamp(version.impactReviewedAtMs, "impactReviewedAtMs");
  nullableString(version.impactReviewedBy, "impactReviewedBy");
  validateImpact(version.impactSummary);
  nullableString(version.approvalRef, "approvalRef");
  nullableTimestamp(version.approvedAtMs, "approvedAtMs");
  nullableString(version.approvedBy, "approvedBy");
  nonEmptyString(version.changeSummary, "changeSummary");
  nullableString(version.rollbackFromVersionId, "rollbackFromVersionId");
  nonEmptyString(version.createdBy, "createdBy");
  timestampIso(version.createdAtMs, "createdAtMs");
  nullableTimestamp(version.publishedAtMs, "publishedAtMs");
  if (Object.hasOwn(version, "publishedBy")) nullableString(version.publishedBy, "publishedBy");
  if (["impact_reviewed", "approved", "scheduled", "published", "archived"].includes(version.status)
      && (version.impactReviewedAtMs === null || !version.impactReviewedBy?.trim() || !version.impactSummary)) {
    fail("reviewed-or-later versions require impact review metadata");
  }
  if (["approved", "scheduled", "published", "archived"].includes(version.status)
      && (!version.approvalRef?.trim() || version.approvedAtMs === null || !version.approvedBy?.trim())) {
    fail("approved-or-later versions require approval metadata");
  }
  if (version.status === "scheduled" && version.scheduledPublishAtMs === null) {\n    fail("scheduled versions require scheduledPublishAtMs");\n  }\n  if (["published", "archived"].includes(version.status)\n      && (version.publishedAtMs === null || !version.publishedBy?.trim())) {
    fail("published versions require publishedAtMs");
  }
  return { monthlyMinor, annualMinor };
}

function deepJsonCopy(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Lossless mapping from the Staging PricingPlanVersion domain object to one
 * immutable PostgreSQL pricing_versions row. MMK monthly fee is the indexed
 * base_fee_minor; every source field and all multi-currency values are retained
 * in pricing_config.schemaVersion=1.
 */
export function toPricingVersionRow(version) {
  const { monthlyMinor } = validateVersion(version);
  const source = deepJsonCopy(version);
  return {
    plan_id: PLAN_IDS[version.tier],
    version_no: version.versionNumber,
    effective_from: timestampIso(version.effectiveAtMs, "effectiveAtMs"),
    effective_until: null,
    billing_model: "hybrid",
    base_fee_minor: monthlyMinor.MMK,
    currency: "MMK",
    pricing_config: {
      schemaVersion: 1,
      source: "PricingPlanVersion",
      sourceVersionId: version.versionId,
      feeMinor: {
        monthly: monthlyMinor,
        annual: validateFeeMap(version.annualFees, "annualFees"),
      },
      version: source,
    },
    status: version.status,
    created_by: version.createdBy,
    published_at: version.publishedAtMs === null ? null : timestampIso(version.publishedAtMs, "publishedAtMs"),
  };
}

/** Rebuild and validate the complete Staging PricingPlanVersion from a SQL row. */
export function fromPricingVersionRow(row) {
  if (!isRecord(row) || !isRecord(row.pricing_config)) fail("database row or pricing_config is invalid");
  if (row.pricing_config.schemaVersion !== 1 || row.pricing_config.source !== "PricingPlanVersion") {
    fail("unsupported pricing_config schema or source");
  }
  const version = row.pricing_config.version;
  const { monthlyMinor } = validateVersion(version);
  const effectiveFromMs = row.effective_from instanceof Date
    ? row.effective_from.getTime()
    : new Date(row.effective_from).getTime();
  const publishedAtMs = row.published_at === null
    ? null
    : row.published_at instanceof Date
      ? row.published_at.getTime()
      : new Date(row.published_at).getTime();
  const indexedBaseFee = typeof row.base_fee_minor === "string" ? Number(row.base_fee_minor) : row.base_fee_minor;
  if (row.plan_id !== PLAN_IDS[version.tier]
      || row.version_no !== version.versionNumber
      || row.status !== version.status
      || row.created_by !== version.createdBy
      || row.currency !== "MMK"
      || row.billing_model !== "hybrid"
      || indexedBaseFee !== monthlyMinor.MMK
      || effectiveFromMs !== version.effectiveAtMs
      || row.effective_until !== null
      || publishedAtMs !== version.publishedAtMs
      || row.pricing_config.sourceVersionId !== version.versionId) {
    fail("indexed database columns do not match the versioned source payload");
  }
  const expectedMonthly = validateFeeMap(version.monthlyFees, "monthlyFees");
  const expectedAnnual = validateFeeMap(version.annualFees, "annualFees");
  const feeMapMatches = (actual, expected) => isRecord(actual)
    && Object.keys(actual).length === CURRENCIES.length
    && CURRENCIES.every((currency) => actual[currency] === expected[currency]);
  if (!feeMapMatches(row.pricing_config.feeMinor?.monthly, expectedMonthly)
      || !feeMapMatches(row.pricing_config.feeMinor?.annual, expectedAnnual)) {
    fail("indexed fee-minor snapshots do not match source currency fees");
  }
  return deepJsonCopy(version);
}

export const PRICING_PLAN_IDS = PLAN_IDS;
