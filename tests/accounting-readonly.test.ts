import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReadOnlyTrialBalance } from '../src/lib/accounting-readonly';

test('builds balanced debit-normal and credit-normal account balances', () => {
  const result = buildReadOnlyTrialBalance([
    {
      id: 'je-1',
      entryNo: 'JE-001',
      lines: [
        { accountCode: '1010', debit: 1000, credit: 0 },
        { accountCode: '4010', debit: 0, credit: 1000 },
      ],
    },
  ]);

  assert.equal(result.totalDebit, 1000);
  assert.equal(result.totalCredit, 1000);
  assert.equal(result.imbalance, 0);
  assert.equal(result.unbalancedEntries.length, 0);
  assert.equal(result.rows.find((row) => row.accountCode === '1010')?.netBalance, 1000);
  assert.equal(result.rows.find((row) => row.accountCode === '4010')?.netBalance, 1000);
});

test('retains unknown account codes and marks them unclassified', () => {
  const result = buildReadOnlyTrialBalance([
    {
      id: 'je-unknown',
      lines: [
        { accountCode: '9999', accountName: 'Legacy Suspense', debit: 25, credit: 0 },
        { accountCode: '1010', debit: 0, credit: 25 },
      ],
    },
  ]);

  const unknown = result.rows.find((row) => row.accountCode === '9999');
  assert.equal(unknown?.category, 'unclassified');
  assert.equal(unknown?.accountName, 'Legacy Suspense');
  assert.equal(unknown?.netBalance, 25);
});

test('reports unbalanced entries without mutating the input journal', () => {
  const entries = [
    {
      id: 'je-bad',
      entryNo: 'JE-BAD',
      lines: [
        { accountCode: '1010', debit: 100, credit: 0 },
        { accountCode: '4010', debit: 0, credit: 90 },
      ],
    },
  ] as const;
  const before = JSON.stringify(entries);

  const result = buildReadOnlyTrialBalance(entries);

  assert.equal(result.unbalancedEntries.length, 1);
  assert.equal(result.unbalancedEntries[0].difference, 10);
  assert.equal(result.imbalance, 10);
  assert.equal(JSON.stringify(entries), before);
});

test('rejects invalid lines explicitly and does not count them in totals', () => {
  const result = buildReadOnlyTrialBalance([
    {
      id: 'je-invalid',
      lines: [
        { accountCode: '1010', debit: 100, credit: 5 },
        { accountCode: '4010', debit: Number.NaN, credit: 0 },
        { accountCode: '1020', debit: -1, credit: 0 },
        { accountCode: '4010', debit: 0, credit: 100 },
      ],
    },
  ]);

  assert.equal(result.invalidLines.length, 3);
  assert.equal(result.totalDebit, 0);
  assert.equal(result.totalCredit, 100);
  assert.equal(result.unbalancedEntries.length, 1);
});

test('uses two-decimal half-up rounding consistently for MMK, THB and USD', () => {
  const journal = [
    {
      id: 'je-currency',
      lines: [
        { accountCode: '1010', debit: 10.255, credit: 0 },
        { accountCode: '4010', debit: 0, credit: 10.255 },
      ],
    },
  ] as const;

  for (const currency of ['MMK', 'THB', 'USD'] as const) {
    const result = buildReadOnlyTrialBalance(journal, currency);
    assert.equal(result.totalDebit, 10.26);
    assert.equal(result.totalCredit, 10.26);
    assert.equal(result.imbalance, 0);
  }
});

test('handles binary floating-point half-cent values with half-up rounding', () => {
  const result = buildReadOnlyTrialBalance([
    {
      id: 'je-half-cent',
      lines: [
        { accountCode: '1010', debit: 1.005, credit: 0 },
        { accountCode: '4010', debit: 0, credit: 1.005 },
      ],
    },
  ], 'MMK');

  assert.equal(result.totalDebit, 1.01);
  assert.equal(result.totalCredit, 1.01);
  assert.equal(result.imbalance, 0);
});
