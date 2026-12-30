import assert from 'node:assert/strict';
import test from 'node:test';
import { approvePricingVersion, createDraftPricingVersion, previewPricingChangeImpact, publishPricingVersion, recordPricingImpactReview, seedDefaultPricingVersions } from '../src/lib/dynamicPricing';

const NOW = Date.UTC(2026, 11, 30);

test('pricing changes require impact review and approval; published history is retained', () => {
  const seed = seedDefaultPricingVersions(NOW);
  const baseline = seed.find(v => v.tier === 'pro' && v.status === 'published');
  assert.ok(baseline);
  const draft = createDraftPricingVersion(seed, {
    tier:'pro', monthlyFees:{MMK:75_000,USD:34,THB:1150,SGD:45}, annualFees:{MMK:750_000,USD:340,THB:11500,SGD:450},
    commissionBps:45, flatTxFeeMmk:25, policy:'GRANDFATHER', effectiveAtMs:NOW+30*86_400_000,
    changeSummary:'Staging verification draft', createdBy:'staging-test', nowMs:NOW+1
  });
  assert.equal(draft.created.status, 'draft');
  assert.equal(approvePricingVersion(draft.versions,{versionId:draft.created.versionId,actor:'admin',approvalRef:'TEST-1',nowMs:NOW+2}).ok,false);
  const impact = previewPricingChangeImpact({candidate:draft.created,tenants:[],nowMs:NOW+3});
  const reviewed = recordPricingImpactReview(draft.versions,{versionId:draft.created.versionId,actor:'admin',impact,nowMs:NOW+3});
  assert.equal(reviewed.ok,true);
  if (!reviewed.ok) return;
  const approved = approvePricingVersion(reviewed.versions,{versionId:draft.created.versionId,actor:'admin',approvalRef:'TEST-1',nowMs:NOW+4});
  assert.equal(approved.ok,true);
  if (!approved.ok) return;
  const published = publishPricingVersion(approved.versions,{versionId:draft.created.versionId,actor:'admin',approvalRef:'TEST-1',nowMs:NOW+5});
  assert.equal(published.ok,true);
  assert.equal(published.versions.find(v=>v.versionId===baseline?.versionId)?.monthlyFees.MMK,65_000);
});
