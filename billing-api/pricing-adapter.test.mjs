import test from "node:test";
import assert from "node:assert/strict";
import { fromPricingVersionRow, toPricingVersionRow } from "./pricing-adapter.mjs";

const versionFixture = () => ({
  versionId: "pv_pro_v3",
  versionNumber: 3,
  tier: "pro",
  status: "published",
  label: "Pro Standard v3",
  monthlyFees: { MMK: 65000, USD: 29, THB: 990, SGD: 39 },
  annualFees: { MMK: 650000, USD: 290, THB: 9900, SGD: 390 },
  regionOverrides: [
    { region: "SG", currency: "SGD", monthlyFee: 39, annualFee: 390, commissionBps: 30, flatTxFee: 0 },
    { region: "TH-BKK", currency: "THB", monthlyFee: 990, annualFee: 9900, commissionBps: 40, flatTxFee: 1 },
  ],
  featureFlags: {
    maxProducts: 10000,
    maxUsers: 100,
    includedTxPerMonth: 5000,
    fifoInventory: true,
    makerChecker: true,
    doubleEntryGl: true,
    multiWarehouse: true,
    customApiWebhooks: false,
    ssoRetention: false,
    prioritySupport: true,
  },
  commissionBps: 100,
  flatTxFeeMmk: 100,
  durationDays: 30,
  policy: "GRANDFATHER",
  effectiveAtMs: Date.UTC(2026, 0, 1),
  scheduledPublishAtMs: null,
  impactReviewedAtMs: Date.UTC(2025, 11, 20),
  impactReviewedBy: "owner-uid",
  impactSummary: {
    affectedTenantsCount: 12,
    grandfatheredTenantsCount: 4,
    currentMonthlyRevenueMmk: 1000000,
    projectedMonthlyRevenueMmk: 1100000,
    monthlyDeltaMmk: 100000,
    monthlyDeltaPct: 10,
    currentCommissionRevenueMmk: 10000,
    projectedCommissionRevenueMmk: 12000,
    commissionDeltaMmk: 2000,
    currentTotalRevenueMmk: 1010000,
    projectedTotalRevenueMmk: 1112000,
  },
  approvalRef: "APR-2025-123",
  approvedAtMs: Date.UTC(2025, 11, 22),
  approvedBy: "second-checker-uid",
  changeSummary: "Annual fee and feature limits revised after impact review.",
  rollbackFromVersionId: "pv_pro_v2",
  createdBy: "platform-owner-uid",
  createdAtMs: Date.UTC(2025, 11, 18),
  publishedAtMs: Date.UTC(2026, 0, 1),
  publishedBy: "publisher-uid",
});

test("PricingPlanVersion round-trips every source field without lossy legacy projection", () => {
  const source = versionFixture();
  const row = toPricingVersionRow(source);
  assert.equal(row.plan_id, "pro");
  assert.equal(row.version_no, 3);
  assert.equal(row.base_fee_minor, 65000);
  assert.equal(row.currency, "MMK");
  assert.equal(row.billing_model, "hybrid");
  assert.deepEqual(row.pricing_config.feeMinor.monthly, { MMK: 65000, USD: 2900, THB: 99000, SGD: 3900 });
  assert.deepEqual(row.pricing_config.feeMinor.annual, { MMK: 650000, USD: 29000, THB: 990000, SGD: 39000 });

  const databaseRow = {
    ...row,
    base_fee_minor: String(row.base_fee_minor),
    effective_from: new Date(row.effective_from),
    published_at: new Date(row.published_at),
  };
  assert.deepEqual(fromPricingVersionRow(databaseRow), source);
});

test("adapter rejects incomplete currency maps, unsupported fields and excessive precision", () => {
  const missingCurrency = versionFixture();
  delete missingCurrency.monthlyFees.SGD;
  assert.throws(() => toPricingVersionRow(missingCurrency), /monthlyFees is missing SGD/);

  const excessivePrecision = versionFixture();
  excessivePrecision.monthlyFees.USD = 1.005;
  assert.throws(() => toPricingVersionRow(excessivePrecision), /more than 2 decimal places/);

  const unknownField = { ...versionFixture(), unreviewedNewField: true };
  assert.throws(() => toPricingVersionRow(unknownField), /unsupported field unreviewedNewField/);
});

test("adapter rejects duplicate region overrides and incomplete approval metadata", () => {
  const duplicateRegion = versionFixture();
  duplicateRegion.regionOverrides.push({ ...duplicateRegion.regionOverrides[0] });
  assert.throws(() => toPricingVersionRow(duplicateRegion), /duplicate region override/);

  const missingApproval = versionFixture();
  missingApproval.approvedBy = null;
  assert.throws(() => toPricingVersionRow(missingApproval), /approved-or-later versions require approval metadata/);
});

test("database indexed columns cannot drift from the lossless pricing payload", () => {
  const row = toPricingVersionRow(versionFixture());
  assert.throws(
    () => fromPricingVersionRow({ ...row, base_fee_minor: "64999" }),
    /indexed database columns do not match/,
  );
  assert.throws(
    () => fromPricingVersionRow({ ...row, pricing_config: { ...row.pricing_config, schemaVersion: 2 } }),
    /unsupported pricing_config schema/,
  );
});

test("draft versions retain full shape without requiring review or approval metadata", () => {
  const draft = versionFixture();
  draft.status = "draft";
  draft.impactReviewedAtMs = null;
  draft.impactReviewedBy = null;
  draft.impactSummary = null;
  draft.approvalRef = null;
  draft.approvedAtMs = null;
  draft.approvedBy = null;
  draft.publishedAtMs = null;
  draft.publishedBy = null;
  assert.equal(fromPricingVersionRow({
    ...toPricingVersionRow(draft),
    base_fee_minor: String(draft.monthlyFees.MMK),
  }).status, "draft");
});
