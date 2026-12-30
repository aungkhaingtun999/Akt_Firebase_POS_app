import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  MAX_APPROVAL_REVISIONS,
  MAX_REVISION_HISTORY_JSON_LEN,
  appendRevisionHistory,
  canMakerModifyRequest,
  isOpenApprovalStatus,
  isTerminalApprovalStatus,
  parseRevisionHistory,
  resolveApprovalStatusTransition,
} from '../src/lib/approvalPolicy';

describe('Maker-Checker re-edit & resubmit workflow', () => {
  it('enforces state machine: PENDING -> MODIFIED -> PENDING -> APPROVED and locks terminal states', () => {
    // Maker saves draft modification: PENDING -> MODIFIED
    const toModified = resolveApprovalStatusTransition('PENDING', 'SAVE_DRAFT');
    assert.deepEqual(toModified, { ok: true, nextStatus: 'MODIFIED' });

    // Maker can edit draft repeatedly: MODIFIED -> MODIFIED
    const editAgain = resolveApprovalStatusTransition('MODIFIED', 'SAVE_DRAFT');
    assert.deepEqual(editAgain, { ok: true, nextStatus: 'MODIFIED' });

    // Checker CANNOT approve while maker is revising (MODIFIED draft)
    const approveDraft = resolveApprovalStatusTransition('MODIFIED', 'APPROVE');
    assert.equal(approveDraft.ok, false);

    // Maker resubmits back to checker queue: MODIFIED -> PENDING
    const resubmit = resolveApprovalStatusTransition('MODIFIED', 'RESUBMIT');
    assert.deepEqual(resubmit, { ok: true, nextStatus: 'PENDING' });

    // Direct save & resubmit from PENDING stays PENDING (with incremented revision)
    const directResubmit = resolveApprovalStatusTransition('PENDING', 'RESUBMIT');
    assert.deepEqual(directResubmit, { ok: true, nextStatus: 'PENDING' });

    // Checker approves once status is PENDING
    const approved = resolveApprovalStatusTransition('PENDING', 'APPROVE');
    assert.deepEqual(approved, { ok: true, nextStatus: 'APPROVED' });

    // Terminal states strictly block ALL edits, resubmits, and approvals
    for (const terminal of ['APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED'] as const) {
      assert.equal(isTerminalApprovalStatus(terminal), true);
      assert.equal(isOpenApprovalStatus(terminal), false);
      assert.equal(resolveApprovalStatusTransition(terminal, 'SAVE_DRAFT').ok, false);
      assert.equal(resolveApprovalStatusTransition(terminal, 'RESUBMIT').ok, false);
      assert.equal(resolveApprovalStatusTransition(terminal, 'APPROVE').ok, false);
    }

    assert.equal(isOpenApprovalStatus('PENDING'), true);
    assert.equal(isOpenApprovalStatus('MODIFIED'), true);
  });

  it('allows only original maker to modify open queue requests (blocks others, PIN overrides, and approved requests)', () => {
    const base = {
      status: 'PENDING' as const,
      approvalMode: 'queue' as const,
      makerUserId: 'op_maker_1',
    };

    assert.equal(canMakerModifyRequest(base, 'op_maker_1'), true);
    assert.equal(canMakerModifyRequest({ ...base, status: 'MODIFIED' }, 'op_maker_1'), true);
    // Different user / checker blocked
    assert.equal(canMakerModifyRequest(base, 'op_checker_2'), false);
    // PIN overrides are immutable
    assert.equal(canMakerModifyRequest({ ...base, approvalMode: 'pin' }, 'op_maker_1'), false);
    // Approved/rejected/expired/cancelled blocked even for original maker
    assert.equal(canMakerModifyRequest({ ...base, status: 'APPROVED' }, 'op_maker_1'), false);
    assert.equal(canMakerModifyRequest({ ...base, status: 'REJECTED' }, 'op_maker_1'), false);
    assert.equal(canMakerModifyRequest({ ...base, status: 'CANCELLED' }, 'op_maker_1'), false);
    assert.equal(canMakerModifyRequest({ ...base, status: 'EXPIRED' }, 'op_maker_1'), false);
  });

  it('bounds revision history JSON to latest 10 entries and <= 16000 bytes', () => {
    let historyJson: string | undefined;
    for (let i = 1; i <= 15; i += 1) {
      historyJson = appendRevisionHistory(historyJson, {
        revision: i,
        action: i % 2 === 1 ? 'SAVE_DRAFT' : 'RESUBMIT',
        fromStatus: i % 2 === 1 ? 'PENDING' : 'MODIFIED',
        toStatus: i % 2 === 1 ? 'MODIFIED' : 'PENDING',
        modifiedAtMs: 1_700_000_000_000 + i * 1000,
        modifiedBy: 'Cashier Aye',
        modificationNote: `Adjusted stock count #${i}`,
        previousSummary: `Prev summary ${i}`,
        nextSummary: `Next summary ${i}`,
        previousReason: `Prev reason ${i}`,
        nextReason: `Next reason ${i}`,
      });
    }
    const parsed = parseRevisionHistory(historyJson);
    assert.equal(parsed.length, MAX_APPROVAL_REVISIONS);
    assert.equal(parsed[0].revision, 6);
    assert.equal(parsed[parsed.length - 1].revision, 15);
    assert.ok((historyJson ?? '').length <= MAX_REVISION_HISTORY_JSON_LEN);
  });

  it('firestore.rules, blueprint, and approvalService enforce strict revision locking and immutability after approval', () => {
    const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const blueprint = JSON.parse(
      readFileSync(resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8'),
    );
    const service = readFileSync(resolve(process.cwd(), 'src/services/approvalService.ts'), 'utf8');

    // Blueprint schema synced
    const bpStatusEnum: string[] = blueprint.entities.ApprovalRequest.properties.status.enum;
    assert.ok(bpStatusEnum.includes('MODIFIED'));
    for (const field of [
      'revision',
      'lastModifiedAtMs',
      'lastModifiedBy',
      'modificationNote',
      'revisionHistoryJson',
    ]) {
      assert.ok(field in blueprint.entities.ApprovalRequest.properties, `Missing blueprint field: ${field}`);
      assert.ok(rules.includes(`'${field}'`), `Missing rules field: ${field}`);
    }

    // Extract approvalRequests block
    const blockStart = rules.indexOf('match /approvalRequests/{requestId}');
    assert.ok(blockStart !== -1);
    const block = rules.slice(blockStart, rules.indexOf('match /customerDisplays', blockStart));

    // Only PENDING/MODIFIED can be updated (APPROVED is immutable)
    assert.match(block, /existing\(\)\.status in \['PENDING', 'MODIFIED'\]/);
    // Checker approval strictly requires PENDING (never MODIFIED draft)
    assert.match(block, /incoming\(\)\.status == 'REJECTED' \|\| existing\(\)\.status == 'PENDING'/);
    // Checker cannot mutate payload/reason/summary during decision
    assert.match(block, /incoming\(\)\.payloadJson == existing\(\)\.payloadJson/);
    assert.match(block, /incoming\(\)\.reason == existing\(\)\.reason/);
    assert.match(block, /incoming\(\)\.summary == existing\(\)\.summary/);
    // Maker modify branch enforces queue-only and monotonic revision increment
    assert.match(block, /existing\(\)\.approvalMode == 'queue'/);
    assert.match(block, /incoming\(\)\.revision == existing\(\)\.revision \+ 1/);
    assert.doesNotMatch(block, /allow update:\s*if true/);

    // Service enforces optimistic revision lock on both approve and modify
    assert.match(service, /resolveApprovalStatusTransition\(freshReq\.status, 'APPROVE'\)/);
    assert.match(service, /if \(liveRev !== expectedRev\)/);
    assert.match(service, /resolveApprovalStatusTransition\(fresh\.status, input\.action\)/);

    // CANCELLED and EXPIRED branches validate mutated fields cleanly without re-running full 33-field validator
    const updateIdx = block.indexOf('allow update:');
    const branchIdx = block.indexOf('isValidApprovalRequest(incoming(), storeId)', updateIdx);
    const cancelIdx = block.indexOf("incoming().status == 'CANCELLED'", updateIdx);
    assert.ok(updateIdx !== -1 && branchIdx > updateIdx);
    assert.ok(cancelIdx > branchIdx, 'isValidApprovalRequest must be scoped inside approve/reject/modify branches');
    assert.match(block, /incoming\(\)\.diff\(existing\(\)\)\.affectedKeys\(\)\.hasOnly\(\['status', 'checkerNote', 'decidedAtMs', 'updatedAt'\]\)/);
    assert.match(block, /incoming\(\)\.diff\(existing\(\)\)\.affectedKeys\(\)\.hasOnly\(\['status', 'decidedAtMs', 'updatedAt'\]\)/);
  });
});
