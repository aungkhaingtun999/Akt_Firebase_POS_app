import { useMemo, useState } from 'react';
import { AlertTriangle, Search, ShieldAlert } from 'lucide-react';
import { formatTimestamp } from '../lib/format';
import type { AuditLog, OwnerChangeLog } from '../types/erp';

interface AuditViewProps {
  logs: AuditLog[];
  ownerChangeLogs?: OwnerChangeLog[];
}

export function AuditView({ logs, ownerChangeLogs = [] }: AuditViewProps) {
  const [tab, setTab] = useState<'store' | 'governance'>('store');
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState<'all' | 'compliance' | 'discount' | 'tax_exempt' | 'sales' | 'refund_void'>('all');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((l) => {
      if (actionFilter === 'compliance') {
        if (!l.summary.startsWith('[COMPLIANCE]') && l.action !== 'DISCOUNT_APPLIED' && l.action !== 'TAX_EXEMPTION') {
          return false;
        }
      } else if (actionFilter === 'discount' && l.action !== 'DISCOUNT_APPLIED') {
        return false;
      } else if (actionFilter === 'tax_exempt' && l.action !== 'TAX_EXEMPTION') {
        return false;
      } else if (actionFilter === 'sales' && l.action !== 'SALE' && l.entity !== 'sale') {
        return false;
      } else if (
        actionFilter === 'refund_void' &&
        !l.action.includes('REFUND') &&
        !l.action.includes('VOID')
      ) {
        return false;
      }
      if (!q) return true;
      return (
        l.summary.toLowerCase().includes(q) ||
        l.action.toLowerCase().includes(q) ||
        l.entity.toLowerCase().includes(q) ||
        (l.entityRef?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [logs, search, actionFilter]);

  const filteredOwnerLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return ownerChangeLogs;
    return ownerChangeLogs.filter(
      (l) =>
        l.comment.toLowerCase().includes(q) ||
        l.action.toLowerCase().includes(q) ||
        l.target.toLowerCase().includes(q) ||
        l.entity.toLowerCase().includes(q) ||
        (l.beforeAfter?.toLowerCase().includes(q) ?? false),
    );
  }, [ownerChangeLogs, search]);

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setTab('store')}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer transition-colors ${
                  tab === 'store'
                    ? 'bg-teal-50 text-teal-800 border border-teal-200'
                    : 'text-slate-600 hover:bg-slate-50 border border-transparent'
                }`}
              >
                Store Audit Trail ({logs.length})
              </button>
              <button
                type="button"
                onClick={() => setTab('governance')}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer transition-colors ${
                  tab === 'governance'
                    ? 'bg-red-50 text-red-800 border border-red-200'
                    : 'text-slate-600 hover:bg-slate-50 border border-transparent'
                }`}
              >
                My Critical Comments ({ownerChangeLogs.length})
              </button>
            </div>
            <p className="text-xs text-slate-500">
              {tab === 'store'
                ? 'Immutable trail of all users’ sales, discounts, tax exemptions, refunds, stock adjustments, and compliance logs.'
                : 'Permanent personal log storing mandatory reason comments and before/after diffs you submitted.'}
            </p>
          </div>
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={tab === 'store' ? 'Filter activity...' : 'Search reason comments...'}
              className="w-full pl-9 pr-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
            />
          </div>
        </div>
        {tab === 'store' && (
          <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100">
            {([
              ['all', 'All Events'],
              ['compliance', 'Compliance'],
              ['discount', 'Discounts'],
              ['tax_exempt', 'Tax Exempt'],
              ['sales', 'Sales'],
              ['refund_void', 'Refunds & Voids'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setActionFilter(id)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md border cursor-pointer transition-colors ${
                  actionFilter === id
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {tab === 'store' ? (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="text-left px-4 py-2.5">Timestamp</th>
                  <th className="text-left px-4 py-2.5">Action</th>
                  <th className="text-left px-4 py-2.5">Entity</th>
                  <th className="text-left px-4 py-2.5">Reference</th>
                  <th className="text-left px-4 py-2.5">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-12 text-center text-xs text-slate-500">
                      No activity recorded yet.
                    </td>
                  </tr>
                ) : (
                  filtered.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 text-xs text-slate-500 tabular-nums whitespace-nowrap">
                        {formatTimestamp(log.createdAt)}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs font-medium text-slate-900">
                        {log.action}
                      </td>
                      <td className="px-4 py-2.5 text-xs capitalize text-slate-600">{log.entity}</td>
                      <td className="px-4 py-2.5 font-mono text-xs text-slate-500">
                        {log.entityRef || '—'}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-slate-700">
                        {log.summary.startsWith('[CRITICAL]') ? (
                          <span className="inline-flex items-start gap-1.5 text-red-800">
                            <ShieldAlert className="w-3.5 h-3.5 text-red-700 shrink-0 mt-0.5" />
                            <span>{log.summary}</span>
                          </span>
                        ) : log.summary.startsWith('[WARNING]') ? (
                          <span className="inline-flex items-start gap-1.5 text-amber-900">
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                            <span>{log.summary}</span>
                          </span>
                        ) : (
                          log.summary
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="text-left px-4 py-2.5">Timestamp</th>
                  <th className="text-left px-4 py-2.5">Severity</th>
                  <th className="text-left px-4 py-2.5">Action / Target</th>
                  <th className="text-left px-4 py-2.5">Mandatory Reason Comment</th>
                  <th className="text-left px-4 py-2.5">Diff</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredOwnerLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-12 text-center text-xs text-slate-500">
                      No critical or warning actions recorded yet.
                    </td>
                  </tr>
                ) : (
                  filteredOwnerLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50/70 align-top">
                      <td className="px-4 py-3 text-xs text-slate-500 tabular-nums whitespace-nowrap">
                        <div>{formatTimestamp(log.createdAt)}</div>
                        <div className="text-[10px] text-slate-400">{log.actorEmail || 'Owner'}</div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {log.severity === 'critical' ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700">
                            <ShieldAlert className="w-3.5 h-3.5" />
                            Critical
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700">
                            <AlertTriangle className="w-3.5 h-3.5" />
                            Warning
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <div className="font-mono font-medium text-slate-900">{log.action}</div>
                        <div className="text-slate-600 mt-0.5">{log.target}</div>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-800 max-w-md whitespace-pre-wrap">
                        {log.comment}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-500 max-w-xs break-words">
                        {log.beforeAfter || '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
