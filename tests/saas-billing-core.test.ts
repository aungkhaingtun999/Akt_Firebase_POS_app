import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBillingIdempotencyKey, calculatePlanProration, calculateTransactionFee, evaluateDunningStage } from '../src/lib/saasBilling';

const DAY = 86_400_000;

test('subscription proration is deterministic and schedules downgrades', () => {
  const up = calculatePlanProration({ fromTier:'basic', toTier:'pro', cycle:'monthly', periodStartMs:0, periodEndMs:30*DAY, changeAtMs:15*DAY });
  assert.equal(up.direction, 'upgrade');
  assert.equal(up.netDueNowMmk, 20_000);
  assert.equal(up.applyImmediately, true);
  const down = calculatePlanProration({ fromTier:'pro', toTier:'basic', cycle:'monthly', periodStartMs:0, periodEndMs:30*DAY, changeAtMs:15*DAY });
  assert.equal(down.direction, 'downgrade');
  assert.equal(down.applyImmediately, false);
  assert.equal(down.creditCarryForwardMmk, 20_000);
});

test('tiered commission cannot exceed gross transaction amount', () => {
  const fee = calculateTransactionFee({ grossAmountMmk:100_000, cumulativeMonthVolumeMmk:4_950_000, txCountThisMonth:2_001, tier:'basic' });
  assert.ok(fee.totalPlatformFeeMmk <= fee.grossAmountMmk);
  assert.equal(fee.netMerchantPayoutMmk + fee.totalPlatformFeeMmk, fee.grossAmountMmk);
});

test('dunning stages and idempotency keys are stable', () => {
  assert.equal(evaluateDunningStage(7).targetLifecycleStatus, 'Grace');
  assert.equal(evaluateDunningStage(14).targetLifecycleStatus, 'Suspended');
  assert.equal(buildBillingIdempotencyKey({scope:'settlement',tenantId:'store_1',refId:'2026-12'}), 'settlement_store_1_2026-12');
});
