import { useEffect, useMemo, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  CheckCircle2,
  CloudUpload,
  Copy,
  Laptop,
  Radio,
  RefreshCw,
  ScanLine,
  Server,
  Smartphone,
  Unplug,
  Wifi,
  WifiOff,
  Check,
  AlertTriangle,
} from 'lucide-react';
import { CameraBarcodeScannerModal } from './CameraBarcodeScannerModal';
import {
  encodeLanPairingPayload,
  fetchHostCatalog,
  flushSecondaryPendingSales,
  getLanHostBridge,
  getOrCreateTerminalId,
  getSavedHostPort,
  isElectronLanHostAvailable,
  loadSecondaryPendingSales,
  normalizeHostUrl,
  pairWithLanHost,
  parseLanPairingPayload,
  saveHostPort,
  saveSecondaryConfig,
  type DeviceSyncMode,
  type LanCatalogSnapshot,
  type LanHostStatus,
  type SecondaryLanConfig,
} from '../lib/lanSync';
import { formatMoney } from '../lib/format';
import type { CurrencyCode, StoreSettings } from '../types/erp';

interface MultiDeviceSyncCardProps {
  store: StoreSettings;
  mode: DeviceSyncMode;
  onModeChange: (mode: DeviceSyncMode) => void;
  hostStatus: LanHostStatus | null;
  onHostStatusChange: (status: LanHostStatus | null) => void;
  catalogSnapshot: LanCatalogSnapshot;
  secondaryConfig: SecondaryLanConfig | null;
  secondaryConnected: boolean;
  secondaryPendingCount: number;
  onSecondaryConfigChange: (cfg: SecondaryLanConfig | null) => void;
  onSecondaryRefresh?: () => Promise<void>;
  onHostFlushToCloud?: () => Promise<{ synced: number; failed: number; remaining: number; lastError: string | null }>;
  isOnlineForCloud: boolean;
  currency: CurrencyCode;
}

export function MultiDeviceSyncCard({
  store,
  mode,
  onModeChange,
  hostStatus,
  onHostStatusChange,
  catalogSnapshot,
  secondaryConfig,
  secondaryConnected,
  secondaryPendingCount,
  onSecondaryConfigChange,
  onSecondaryRefresh,
  onHostFlushToCloud,
  isOnlineForCloud,
  currency,
}: MultiDeviceSyncCardProps) {
  const isElectron = isElectronLanHostAvailable();
  const bridge = getLanHostBridge();

  // Host state
  const [hostPort, setHostPort] = useState(() => getSavedHostPort());
  const [selectedUrl, setSelectedUrl] = useState('');
  const [hostBusy, setHostBusy] = useState(false);
  const [flushingHost, setFlushingHost] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);

  // Secondary state
  const [secUrl, setSecUrl] = useState(secondaryConfig?.hostUrl ?? '');
  const [secToken, setSecToken] = useState(secondaryConfig?.pairingToken ?? '');
  const [secName, setSecName] = useState(secondaryConfig?.terminalName ?? 'Secondary POS');
  const [secBusy, setSecBusy] = useState(false);
  const [secScannerOpen, setSecScannerOpen] = useState(false);
  const [flushingSec, setFlushingSec] = useState(false);

  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err' | 'warn'; text: string } | null>(null);

  useEffect(() => {
    if (hostStatus?.urls?.length) {
      if (!selectedUrl || !hostStatus.urls.includes(selectedUrl)) {
        setSelectedUrl(hostStatus.primaryUrl);
      }
    } else if (hostStatus?.primaryUrl && !selectedUrl) {
      setSelectedUrl(hostStatus.primaryUrl);
    }
  }, [hostStatus, selectedUrl]);

  useEffect(() => {
    if (secondaryConfig) {
      setSecUrl(secondaryConfig.hostUrl);
      setSecToken(secondaryConfig.pairingToken);
      setSecName(secondaryConfig.terminalName);
    }
  }, [secondaryConfig]);

  const activeHostUrl = selectedUrl || hostStatus?.primaryUrl || `http://127.0.0.1:${hostPort}`;

  const pairingQrValue = useMemo(() => {
    if (!hostStatus?.pairingToken) return '';
    return encodeLanPairingPayload({
      v: 1,
      host: activeHostUrl,
      token: hostStatus.pairingToken,
      storeId: store.id,
      storeName: store.name,
    });
  }, [hostStatus?.pairingToken, activeHostUrl, store.id, store.name]);

  const handleSelectMode = async (next: DeviceSyncMode) => {
    setFeedback(null);
    if (next === mode) return;
    if (mode === 'host' && hostStatus?.running && bridge) {
      try {
        const stopped = await bridge.stopHost();
        onHostStatusChange(stopped);
      } catch {
        // ignore stop errors
      }
    }
    onModeChange(next);
  };

  const handleStartHost = async () => {
    if (!bridge) return;
    setHostBusy(true);
    setFeedback(null);
    try {
      saveHostPort(hostPort);
      const next = await bridge.startHost({
        port: hostPort,
        storeId: store.id,
        storeName: store.name,
        catalog: catalogSnapshot,
      });
      onHostStatusChange(next);
      setFeedback({
        type: 'ok',
        text: `Main POS Host server is live on ${next.primaryUrl}. Secondary terminals on the same Wi-Fi can scan the QR code to connect.`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not start LAN Host server.',
      });
    } finally {
      setHostBusy(false);
    }
  };

  const handleStopHost = async () => {
    if (!bridge) return;
    setHostBusy(true);
    setFeedback(null);
    try {
      const next = await bridge.stopHost();
      onHostStatusChange(next);
      setFeedback({ type: 'warn', text: 'Main POS Host server stopped.' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not stop LAN Host server.',
      });
    } finally {
      setHostBusy(false);
    }
  };

  const handleRegenerateToken = async () => {
    if (!bridge) return;
    setHostBusy(true);
    setFeedback(null);
    try {
      const next = await bridge.regenerateToken();
      onHostStatusChange(next);
      setFeedback({
        type: 'ok',
        text: 'Pairing code regenerated. Previous secondary terminals must re-scan the new QR code.',
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to regenerate pairing code.',
      });
    } finally {
      setHostBusy(false);
    }
  };

  const handleFlushHostCloud = async () => {
    if (!onHostFlushToCloud) return;
    setFlushingHost(true);
    setFeedback(null);
    try {
      const res = await onHostFlushToCloud();
      if (res.lastError) {
        setFeedback({ type: 'err', text: `Synced ${res.synced}, failed ${res.failed}: ${res.lastError}` });
      } else {
        setFeedback({
          type: 'ok',
          text:
            res.synced > 0
              ? `Synced ${res.synced} LAN sale(s) to Cloud Firestore. Remaining: ${res.remaining}.`
              : 'All LAN sales are already synced to Cloud Firestore.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to sync LAN queue to Cloud.',
      });
    } finally {
      setFlushingHost(false);
    }
  };

  const handlePairSecondary = async (override?: { hostUrl: string; token: string; storeName?: string }) => {
    const cleanUrl = normalizeHostUrl(override?.hostUrl ?? secUrl);
    const cleanToken = (override?.token ?? secToken).trim();
    const cleanName = secName.trim() || 'Secondary POS';
    if (!cleanUrl || !cleanToken) {
      setFeedback({ type: 'err', text: 'Enter the Host URL and Pairing Code (or scan the Host QR).' });
      return;
    }

    setSecBusy(true);
    setFeedback(null);
    const cfg: SecondaryLanConfig = {
      hostUrl: cleanUrl,
      pairingToken: cleanToken,
      terminalName: cleanName,
      terminalId: getOrCreateTerminalId(),
      storeId: store.id,
      storeName: override?.storeName,
    };
    try {
      const res = await pairWithLanHost(cfg);
      const saved: SecondaryLanConfig = {
        ...cfg,
        storeId: res.storeId || store.id,
        storeName: res.storeName || cfg.storeName,
      };
      saveSecondaryConfig(saved);
      onSecondaryConfigChange(saved);
      setSecUrl(saved.hostUrl);
      setSecToken(saved.pairingToken);
      const prodCount = res.catalog?.products?.length ?? 0;
      setFeedback({
        type: 'ok',
        text: `Connected to ${res.storeName || 'Main POS Host'} (${prodCount} products synced locally over Wi-Fi).`,
      });
      await onSecondaryRefresh?.();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not connect to Main POS Host.',
      });
    } finally {
      setSecBusy(false);
    }
  };

  const handleDisconnectSecondary = () => {
    saveSecondaryConfig(null);
    onSecondaryConfigChange(null);
    setFeedback({ type: 'warn', text: 'Disconnected from Main POS Host.' });
  };

  const handleFlushSecondary = async () => {
    if (!secondaryConfig) return;
    setFlushingSec(true);
    setFeedback(null);
    try {
      const res = await flushSecondaryPendingSales(secondaryConfig);
      await fetchHostCatalog(secondaryConfig).catch(() => {});
      await onSecondaryRefresh?.();
      setFeedback({
        type: res.remaining === 0 ? 'ok' : 'warn',
        text:
          res.sent > 0
            ? `Uploaded ${res.sent} buffered sale(s) to Main POS Host. Remaining: ${res.remaining}.`
            : res.remaining > 0
              ? `Main POS Host unreachable right now (${res.remaining} sale(s) safely buffered).`
              : 'All secondary sales are already delivered to Main POS Host.',
      });
    } finally {
      setFlushingSec(false);
    }
  };

  const copyText = (value: string, setter: (v: boolean) => void) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setter(true);
      setTimeout(() => setter(false), 1800);
    });
  };

  const modes: {
    id: DeviceSyncMode;
    title: string;
    desc: string;
    icon: typeof Smartphone;
  }[] = [
    {
      id: 'standalone',
      title: 'Standalone POS',
      desc: 'Single device operating independently.',
      icon: Smartphone,
    },
    {
      id: 'host',
      title: 'Main POS Host',
      desc: 'Primary server for secondary terminals.',
      icon: Server,
    },
    {
      id: 'secondary',
      title: 'Secondary Terminal',
      desc: 'Secondary POS or tablet connecting over Wi-Fi.',
      icon: Radio,
    },
  ];

  const liveSecondaryQueueCount = secondaryPendingCount || loadSecondaryPendingSales().length;

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden text-xs">
      {/* Header matching attached screenshot */}
      <div className="p-5 sm:p-6 space-y-4">
        <h3 className="text-base font-semibold text-slate-900">Multi-Device Offline Sync</h3>

        <div className="flex items-center gap-2.5 px-3.5 py-2.5 bg-sky-50/70 border border-sky-200/80 rounded-lg text-slate-800">
          <Wifi className="w-4 h-4 text-sky-600 shrink-0" />
          <span className="text-xs font-semibold">Multi-Device Offline Realtime Sync</span>
        </div>

        {/* 3 Selectable Mode Cards */}
        <div className="space-y-3">
          {modes.map((m) => {
            const Icon = m.icon;
            const active = mode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => void handleSelectMode(m.id)}
                className={`w-full text-left px-4 py-4 rounded-lg border-2 transition-colors flex items-center justify-between gap-3 cursor-pointer ${
                  active
                    ? 'bg-[#0b63e5] border-[#0b63e5] text-white'
                    : 'bg-white border-[#2f7ae5]/70 text-slate-900 hover:bg-sky-50/40'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-white' : 'text-[#0b63e5]'}`} />
                    <span className="text-sm font-semibold">{m.title}</span>
                  </div>
                  <p className={`text-xs mt-1 ${active ? 'text-sky-100' : 'text-slate-500'}`}>
                    {m.desc}
                  </p>
                </div>
                {active && <CheckCircle2 className="w-5 h-5 text-white shrink-0" />}
              </button>
            );
          })}
        </div>

        {feedback && (
          <div
            className={`p-3 rounded-lg border text-xs ${
              feedback.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : feedback.type === 'warn'
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-red-50 border-red-200 text-red-700'
            }`}
          >
            {feedback.text}
          </div>
        )}

        {/* Standalone Summary */}
        {mode === 'standalone' && (
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-600 flex items-start gap-2.5">
            <Laptop className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
            <span>
              This device works directly with Firebase Cloud sync when online. Switch to{' '}
              <strong>Main POS Host</strong> on the main Windows PC (.exe) or{' '}
              <strong>Secondary Terminal</strong> on shop tablets/phones to sell over local Wi-Fi even when internet drops.
            </span>
          </div>
        )}

        {/* Main POS Host Control Panel */}
        {mode === 'host' && (
          <div className="space-y-4 pt-3 border-t border-slate-200">
            {!isElectron ? (
              <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2.5 text-amber-900">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <div className="font-semibold">
                    Windows Desktop (.exe) Required to Run Main POS Host Server
                  </div>
                  <p className="text-[11px] leading-relaxed">
                    Web browsers cannot open a local Wi-Fi server port for other phones/tablets. Open{' '}
                    <strong>Akt_A_SS ERP & POS (.exe)</strong> on your main counter Windows PC, select{' '}
                    <strong>Main POS Host</strong> there, and scan its QR code from this browser or any tablet on the same Wi-Fi.
                  </p>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-semibold ${
                        hostStatus?.running
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      <span
                        className={`w-2 h-2 rounded-full ${
                          hostStatus?.running ? 'bg-emerald-500' : 'bg-slate-400'
                        }`}
                      />
                      {hostStatus?.running ? `Host Server Running (:${hostStatus.port})` : 'Host Server Stopped'}
                    </span>
                    {hostStatus?.catalogSummary && (
                      <span className="text-[11px] text-slate-500 font-mono">
                        {hostStatus.catalogSummary.products} products cached
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={1025}
                      max={65535}
                      disabled={hostStatus?.running}
                      value={hostPort}
                      onChange={(e) => setHostPort(Number(e.target.value) || 47820)}
                      className="w-24 px-2.5 py-1.5 font-mono bg-slate-50 border border-slate-200 rounded-lg disabled:opacity-60"
                      title="Local LAN TCP Port"
                    />
                    {hostStatus?.running ? (
                      <button
                        type="button"
                        disabled={hostBusy}
                        onClick={() => void handleStopHost()}
                        className="px-3.5 py-1.5 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg cursor-pointer"
                      >
                        Stop Host
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={hostBusy}
                        onClick={() => void handleStartHost()}
                        className="px-4 py-1.5 text-xs font-medium text-white bg-[#0b63e5] hover:bg-[#0952be] rounded-lg cursor-pointer disabled:opacity-50"
                      >
                        {hostBusy ? 'Starting...' : 'Start LAN Host Server'}
                      </button>
                    )}
                  </div>
                </div>

                {hostStatus?.running && (
                  <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                    {/* Left: QR Pairing Card */}
                    <div className="md:col-span-5 p-4 bg-slate-50 border border-slate-200 rounded-xl flex flex-col items-center text-center space-y-2.5">
                      <div className="bg-white p-3 rounded-lg border border-slate-200">
                        <QRCodeSVG value={pairingQrValue} size={160} level="M" />
                      </div>
                      <div className="text-xs font-semibold text-slate-900">
                        Scan on Secondary POS / Tablet
                      </div>
                      <p className="text-[10px] text-slate-500 leading-snug">
                        Same shop Wi-Fi required. Allow TCP port{' '}
                        <span className="font-mono font-semibold">{hostStatus.port}</span> in Windows Firewall if prompted.
                      </p>
                    </div>

                    {/* Right: LAN URLs, Pairing Code, Connected Terminals, Queue */}
                    <div className="md:col-span-7 space-y-3">
                      <div className="space-y-1.5">
                        <label className="text-[11px] font-medium text-slate-600">
                          Host Wi-Fi Address (URL)
                        </label>
                        <div className="flex gap-2">
                          <select
                            value={activeHostUrl}
                            onChange={(e) => setSelectedUrl(e.target.value)}
                            className="flex-1 px-3 py-2 font-mono text-[11px] bg-slate-50 border border-slate-200 rounded-lg"
                          >
                            {(hostStatus.urls.length > 0 ? hostStatus.urls : [hostStatus.primaryUrl]).map((u) => (
                              <option key={u} value={u}>
                                {u}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={() => copyText(activeHostUrl, setCopiedUrl)}
                            className="px-2.5 py-2 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
                            title="Copy Host URL"
                          >
                            {copiedUrl ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-600" />}
                          </button>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-[11px] font-medium text-slate-600">
                          Pairing Security Token
                        </label>
                        <div className="flex gap-2">
                          <input
                            readOnly
                            value={hostStatus.pairingToken}
                            className="flex-1 px-3 py-2 font-mono text-[11px] bg-slate-50 border border-slate-200 rounded-lg"
                          />
                          <button
                            type="button"
                            onClick={() => copyText(hostStatus.pairingToken, setCopiedToken)}
                            className="px-2.5 py-2 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
                            title="Copy Token"
                          >
                            {copiedToken ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-600" />}
                          </button>
                          <button
                            type="button"
                            disabled={hostBusy}
                            onClick={() => void handleRegenerateToken()}
                            className="px-2.5 py-2 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer text-slate-600"
                            title="Regenerate Token"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* LAN Sales Queue -> Cloud */}
                      <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-[11px] font-semibold text-slate-900">
                            LAN Offline Sales Queue: {hostStatus.queuedSalesCount}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            Synced to Cloud so far: {hostStatus.syncedCount} · Auto-uploads when internet returns
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={flushingHost || !isOnlineForCloud || hostStatus.queuedSalesCount === 0}
                          onClick={() => void handleFlushHostCloud()}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-md cursor-pointer"
                        >
                          <CloudUpload className="w-3.5 h-3.5" />
                          <span>{flushingHost ? 'Syncing...' : 'Sync to Cloud'}</span>
                        </button>
                      </div>

                      {/* Recent queued sales preview */}
                      {hostStatus.queuedSales.length > 0 && (
                        <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-36 overflow-y-auto">
                          {hostStatus.queuedSales.slice(-5).reverse().map((s) => (
                            <div key={s.clientSaleId} className="px-3 py-2 flex items-center justify-between text-[11px]">
                              <div className="truncate">
                                <span className="font-semibold text-slate-900">{s.terminalName}</span>
                                <span className="text-slate-400"> · {s.sale.items?.length ?? 0} item(s)</span>
                              </div>
                              <span className="font-mono font-semibold text-slate-800 shrink-0">
                                {formatMoney(s.sale.total || 0, currency)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Connected Terminals List */}
                {hostStatus?.running && (
                  <div className="space-y-2">
                    <div className="text-[11px] font-semibold text-slate-600">
                      Connected Secondary Terminals ({hostStatus.connectedTerminals.length})
                    </div>
                    {hostStatus.connectedTerminals.length === 0 ? (
                      <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-400 text-center">
                        Waiting for secondary terminals to scan the QR code...
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {hostStatus.connectedTerminals.map((t) => (
                          <div
                            key={t.id}
                            className="p-2.5 bg-emerald-50/60 border border-emerald-200 rounded-lg flex items-center justify-between"
                          >
                            <div className="min-w-0">
                              <div className="font-semibold text-slate-900 truncate">{t.name}</div>
                              <div className="text-[10px] font-mono text-slate-500">{t.ip || 'LAN'}</div>
                            </div>
                            <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-700">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                              Live
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Secondary Terminal Pairing Panel */}
        {mode === 'secondary' && (
          <div className="space-y-4 pt-3 border-t border-slate-200">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-semibold ${
                    secondaryConnected
                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                      : secondaryConfig
                        ? 'bg-amber-50 text-amber-800 border-amber-200'
                        : 'bg-slate-100 text-slate-600 border-slate-200'
                  }`}
                >
                  {secondaryConnected ? (
                    <Wifi className="w-3.5 h-3.5" />
                  ) : (
                    <WifiOff className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {secondaryConnected
                      ? 'Connected to Main Host'
                      : secondaryConfig
                        ? 'Reconnecting to Host...'
                        : 'Not Paired'}
                  </span>
                </span>
                {liveSecondaryQueueCount > 0 && (
                  <span className="px-2 py-1 text-[11px] font-mono font-semibold bg-amber-50 text-amber-800 border border-amber-200 rounded-md">
                    {liveSecondaryQueueCount} buffered
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSecScannerOpen(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#0b63e5] hover:bg-[#0952be] rounded-lg cursor-pointer"
              >
                <ScanLine className="w-3.5 h-3.5" />
                <span>Scan Host QR</span>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-slate-600 mb-1">Terminal Name</label>
                <input
                  value={secName}
                  onChange={(e) => setSecName(e.target.value)}
                  placeholder="e.g. Cashier Tablet 2"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Main Host URL</label>
                <input
                  value={secUrl}
                  onChange={(e) => setSecUrl(e.target.value)}
                  placeholder="http://192.168.1.50:47820"
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Pairing Token</label>
                <input
                  value={secToken}
                  onChange={(e) => setSecToken(e.target.value)}
                  placeholder="Paste code or scan QR"
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] text-slate-500">
                Tip: Use separate staff accounts on secondary terminals when Single-Session Lock is enabled.
              </div>
              <div className="flex items-center gap-2">
                {secondaryConfig && liveSecondaryQueueCount > 0 && (
                  <button
                    type="button"
                    disabled={flushingSec}
                    onClick={() => void handleFlushSecondary()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${flushingSec ? 'animate-spin' : ''}`} />
                    <span>Flush Queue ({liveSecondaryQueueCount})</span>
                  </button>
                )}
                {secondaryConfig && (
                  <button
                    type="button"
                    onClick={handleDisconnectSecondary}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg cursor-pointer"
                  >
                    <Unplug className="w-3.5 h-3.5" />
                    <span>Disconnect</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={secBusy}
                  onClick={() => void handlePairSecondary()}
                  className="px-4 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {secBusy ? 'Connecting...' : secondaryConfig ? 'Reconnect Host' : 'Connect to Host'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {secScannerOpen && (
        <CameraBarcodeScannerModal
          title="Scan Main POS Host QR"
          subtitle="Point your camera at the QR code shown under Settings → Multi-Device Offline Sync → Main POS Host on your Windows PC."
          mode="single"
          onScan={(code) => {
            const parsed = parseLanPairingPayload(code);
            if (!parsed) {
              return {
                code,
                message: 'Not a valid Akt_A_SS LAN Host QR code.',
                status: 'warn',
              };
            }
            setSecScannerOpen(false);
            void handlePairSecondary({
              hostUrl: parsed.host,
              token: parsed.token,
              storeName: parsed.storeName,
            });
            return {
              code: parsed.host,
              message: `Pairing with ${parsed.storeName || parsed.host}...`,
              status: 'ok',
            };
          }}
          onClose={() => setSecScannerOpen(false)}
        />
      )}
    </div>
  );
}
