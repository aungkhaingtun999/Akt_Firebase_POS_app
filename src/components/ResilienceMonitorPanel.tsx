import { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Gauge,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  firestoreCircuitBreaker,
  runtimeMonitor,
  type MonitorSnapshot,
} from '../lib/resilience';
import { offlineQueue } from '../lib/offlineQueue';
import { runResilienceLoadTest, type LoadTestReport } from '../lib/loadTester';

const USER_PRESETS = [100, 500, 1000, 2000];

export function ResilienceMonitorPanel() {
  const [snap, setSnap] = useState<MonitorSnapshot>(() => runtimeMonitor.getSnapshot());
  const [queueStats, setQueueStats] = useState(() => offlineQueue.getStats());
  const [virtualUsers, setVirtualUsers] = useState<number>(1000);
  const [running, setRunning] = useState(false);
  const [progressLabel, setProgressLabel] = useState('');
  const [progressPct, setProgressPct] = useState(0);
  const [report, setReport] = useState<LoadTestReport | null>(null);

  useEffect(() => {
    const unsubMonitor = runtimeMonitor.subscribe(() => setSnap(runtimeMonitor.getSnapshot()));
    const unsubQueue = offlineQueue.subscribe(() => setQueueStats(offlineQueue.getStats()));
    return () => {
      unsubMonitor();
      unsubQueue();
    };
  }, []);

  const handleRunLoadTest = async () => {
    setRunning(true);
    setProgressLabel('Initializing concurrency harness...');
    setProgressPct(5);
    try {
      const next = await runResilienceLoadTest({
        virtualUsers,
        onProgress: (label, pct) => {
          setProgressLabel(label);
          setProgressPct(pct);
        },
      });
      setReport(next);
    } finally {
      setRunning(false);
    }
  };

  const circuitBadge =
    snap.circuitState === 'closed'
      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
      : snap.circuitState === 'half-open'
        ? 'bg-amber-50 text-amber-800 border-amber-200'
        : 'bg-red-50 text-red-700 border-red-200';

  return (
    <div className="space-y-4">
      {/* Live Resilience KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>Circuit Breaker</span>
            <ShieldCheck className="w-3.5 h-3.5 text-teal-700" />
          </div>
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span className={`px-2 py-0.5 text-[11px] font-mono font-semibold uppercase border rounded ${circuitBadge}`}>
              {snap.circuitState}
            </span>
            {snap.circuitState !== 'closed' && (
              <button
                type="button"
                onClick={() => {
                  firestoreCircuitBreaker.reset();
                  setSnap(runtimeMonitor.getSnapshot());
                }}
                className="text-[11px] text-teal-700 hover:underline cursor-pointer"
              >
                Reset
              </button>
            )}
          </div>
          <div className="text-[11px] text-slate-400">Trips: {snap.circuitTrips}</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>Latency (P50 / P95 / P99)</span>
            <Gauge className="w-3.5 h-3.5 text-slate-400" />
          </div>
          <div className="text-sm font-mono font-semibold text-slate-900 tabular-nums pt-0.5">
            {snap.p50Ms} / {snap.p95Ms} / {snap.p99Ms} ms
          </div>
          <div className="text-[11px] text-slate-400">
            {snap.totalOps} ops · {snap.errorRatePct}% error rate
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>Concurrency Guards</span>
            <Activity className="w-3.5 h-3.5 text-slate-400" />
          </div>
          <div className="text-sm font-mono font-semibold text-slate-900 tabular-nums pt-0.5">
            {snap.idempotencyHits} dedup · {snap.conflicts} locks
          </div>
          <div className="text-[11px] text-slate-400">
            {snap.retries} retries · {snap.rateLimited} rate-limited
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>Durable Offline Queue</span>
            <RefreshCw className="w-3.5 h-3.5 text-slate-400" />
          </div>
          <div className="text-sm font-mono font-semibold text-slate-900 tabular-nums pt-0.5">
            {queueStats.pending} pending · {queueStats.deadLetter} failed
          </div>
          <div className="flex items-center gap-3 pt-0.5">
            {queueStats.pending > 0 && (
              <button
                type="button"
                onClick={() => void offlineQueue.flush()}
                className="text-[11px] text-teal-700 hover:underline cursor-pointer"
              >
                Flush Now
              </button>
            )}
            {queueStats.deadLetter > 0 && (
              <button
                type="button"
                onClick={() => offlineQueue.retryDeadLetters()}
                className="text-[11px] text-amber-700 hover:underline cursor-pointer"
              >
                Retry Dead-Letters
              </button>
            )}
            {queueStats.total === 0 && (
              <span className="text-[11px] text-slate-400">Queue empty</span>
            )}
          </div>
        </div>
      </div>

      {/* Interactive Load Test Runner */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Concurrency & Resilience Load Test</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Benchmarks optimistic locking contention, idempotent retry storms, token-bucket burst shedding, circuit breaker failover, and strict payload validation inside this session.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={virtualUsers}
              disabled={running}
              onChange={(e) => setVirtualUsers(Number(e.target.value))}
              className="px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg font-mono"
            >
              {USER_PRESETS.map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()} virtual users
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={running}
              onClick={() => void handleRunLoadTest()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{running ? 'Running...' : 'Run Load Test'}</span>
            </button>
          </div>
        </div>

        {running && (
          <div className="space-y-1.5">
            <div className="flex justify-between text-[11px] text-slate-600">
              <span>{progressLabel}</span>
              <span className="font-mono">{progressPct}%</span>
            </div>
            <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-teal-700 transition-all duration-200"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}

        {report && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs">
              <div className="flex items-center gap-2 font-medium text-slate-800">
                {report.overallPassed ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                ) : (
                  <XCircle className="w-4 h-4 text-red-600" />
                )}
                <span>
                  {report.overallPassed ? 'All scenarios passed' : 'One or more scenarios failed'} ({report.totalRequests.toLocaleString()} total ops)
                </span>
              </div>
              <span className="font-mono text-[11px] text-slate-500">
                {new Date(report.ranAtMs).toLocaleTimeString()}
              </span>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2 font-medium">Scenario</th>
                    <th className="px-3 py-2 font-medium text-right">Ops</th>
                    <th className="px-3 py-2 font-medium text-right">Ops/s</th>
                    <th className="px-3 py-2 font-medium text-right">P50 / P95 / P99</th>
                    <th className="px-3 py-2 font-medium">Result</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {report.scenarios.map((s) => (
                    <tr key={s.name} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-slate-900">{s.name}</div>
                        <div className="text-[11px] text-slate-500">{s.detail}</div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums">{s.totalOps.toLocaleString()}</td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums">{s.opsPerSec.toLocaleString()}</td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-600">
                        {s.p50Ms} / {s.p95Ms} / {s.p99Ms} ms
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`inline-flex px-1.5 py-0.5 text-[10px] font-mono font-semibold uppercase border rounded ${
                            s.passed
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-red-50 text-red-700 border-red-200'
                          }`}
                        >
                          {s.passed ? 'PASS' : 'FAIL'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Recent Errors & Telemetry Controls */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-xs font-semibold text-slate-900">Recent Runtime Errors ({snap.recentErrors.length})</h3>
          <button
            type="button"
            onClick={() => runtimeMonitor.reset()}
            className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-800 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset Metrics</span>
          </button>
        </div>
        {snap.recentErrors.length === 0 ? (
          <div className="px-5 py-6 text-center text-xs text-slate-400">
            No runtime errors recorded in this session.
          </div>
        ) : (
          <div className="divide-y divide-slate-100 max-h-60 overflow-y-auto">
            {snap.recentErrors.map((err, i) => (
              <div key={`${err.ts}-${i}`} className="px-5 py-2.5 flex items-start justify-between gap-4 text-xs">
                <div className="min-w-0">
                  <span className="font-mono text-[10px] uppercase px-1.5 py-0.5 bg-red-50 text-red-700 border border-red-200 rounded mr-2">
                    {err.op}
                  </span>
                  <span className="text-slate-700 break-words">{err.message}</span>
                </div>
                <span className="font-mono text-[11px] text-slate-400 shrink-0">
                  {new Date(err.ts).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
