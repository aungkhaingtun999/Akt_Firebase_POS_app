import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  RefreshCw,
  Smartphone,
  StopCircle,
  Wifi,
  X,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import type { LanHostStatus } from '../lib/lanSync';
import {
  buildPhoneScannerUrl,
  getSavedScannerBaseUrl,
  saveScannerBaseUrl,
  type PhoneScannerSession,
  type PhoneScannerTransport,
} from '../lib/phoneScanner';
import type { LanguageCode } from '../types/erp';

export interface RecentRemoteScan {
  id: string;
  barcode: string;
  message: string;
  status: 'ok' | 'warn';
  scannerName: string;
  at: string;
}

interface PhoneScannerPairModalProps {
  lang: LanguageCode;
  storeId: string;
  terminalId: string;
  syncAuthorized: boolean;
  session: PhoneScannerSession | null;
  creating: boolean;
  error: string | null;
  lanHostStatus: LanHostStatus | null;
  recentScans: RecentRemoteScan[];
  onCreateCloudSession: () => Promise<void>;
  onStopCloudSession: () => Promise<void>;
  onClose: () => void;
}

export function PhoneScannerPairModal({
  lang,
  storeId,
  terminalId,
  syncAuthorized,
  session,
  creating,
  error,
  lanHostStatus,
  recentScans,
  onCreateCloudSession,
  onStopCloudSession,
  onClose,
}: PhoneScannerPairModalProps) {
  const lanReady = Boolean(lanHostStatus?.running && lanHostStatus.primaryUrl && lanHostStatus.pairingToken);
  const [transport, setTransport] = useState<PhoneScannerTransport>(() =>
    !syncAuthorized && lanReady ? 'lan' : 'cloud',
  );
  const [baseUrl, setBaseUrl] = useState<string>(() => getSavedScannerBaseUrl());
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [copied, setCopied] = useState(false);

  const activeQrUrl = (() => {
    if (transport === 'lan' && lanHostStatus?.running && lanHostStatus.pairingToken) {
      return buildPhoneScannerUrl({
        baseUrl,
        transport: 'lan',
        storeId,
        sessionId: `lan_${terminalId}`,
        token: lanHostStatus.pairingToken,
        terminalId,
        lanHostUrl: lanHostStatus.primaryUrl,
      });
    }
    if (session) {
      return buildPhoneScannerUrl({
        baseUrl,
        transport: 'cloud',
        storeId: session.storeId,
        sessionId: session.sessionId,
        token: session.pairToken,
        terminalId: session.terminalId,
        shortCode: session.shortCode,
      });
    }
    return '';
  })();

  const handleCopy = async () => {
    if (!activeQrUrl) return;
    try {
      await navigator.clipboard.writeText(activeQrUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center bg-slate-900/65 p-3 sm:p-4">
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-md max-h-[92vh] flex flex-col overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-teal-50 border border-teal-200 text-teal-700 flex items-center justify-center shrink-0">
              <Smartphone className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-slate-900 truncate">
                {lang === 'my'
                  ? 'Phone Camera ကြိုးမဲ့ Scanner ချိတ်ရန်'
                  : 'Phone Wireless Barcode Scanner'}
              </h3>
              <p className="text-[11px] text-slate-500 truncate">
                POS #{terminalId} · {lang === 'my' ? 'QR ဖတ်ပြီး တိုက်ရိုက် scan ဖတ်နိုင်သည်' : 'Scan QR on phone to beam barcodes live'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 overflow-y-auto text-xs">
          {/* Honest Bluetooth note */}
          <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-600 leading-relaxed">
            {lang === 'my'
              ? 'ဖုန်း browser များသည် Bluetooth HID keyboard အဖြစ် Windows/Android နှင့် တိုက်ရိုက်ချိတ်မရသဖြင့်၊ ဤစနစ်က ဖုန်းကင်မရာကို Wi-Fi / Cloud မှတစ်ဆင့် Bluetooth scanner ကဲ့သို့ အချိန်နှင့်တပြေးညီ POS Cart ထဲ တိုက်ရိုက်ပို့ပေးပါသည်။'
              : 'Phone browsers cannot emulate a native OS Bluetooth HID keyboard directly, so this links your phone camera wirelessly over Cloud or local Wi-Fi — point, beep, and items add straight to your POS cart.'}
          </div>

          {/* Transport selector (shown when Desktop LAN Host is running) */}
          {lanReady && (
            <div className="grid grid-cols-2 gap-1.5 p-1 rounded-lg bg-slate-100 border border-slate-200">
              <button
                type="button"
                onClick={() => setTransport('cloud')}
                className={`py-1.5 px-2.5 rounded-md text-[11px] font-semibold cursor-pointer ${
                  transport === 'cloud'
                    ? 'bg-teal-700 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Cloud Live (4G/Wi-Fi)
              </button>
              <button
                type="button"
                onClick={() => setTransport('lan')}
                className={`py-1.5 px-2.5 rounded-md text-[11px] font-semibold cursor-pointer ${
                  transport === 'lan'
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Shop Wi-Fi LAN (Offline)
              </button>
            </div>
          )}

          {error && (
            <div className="p-2.5 rounded-lg border border-red-200 bg-red-50 text-red-800 text-[11px] flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {transport === 'cloud' && !syncAuthorized && (
            <div className="p-2.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 text-[11px]">
              {lang === 'my'
                ? 'Cloud Sync ပိတ်ထားပါသဖြင့် Cloud Phone Scanner အသုံးမပြုနိုင်ပါ။ Desktop App တွင် Main POS Host ဖွင့်ပြီး Shop Wi-Fi LAN ဖြင့် သုံးနိုင်ပါသည်။'
                : 'Cloud sync is currently locked for this account. Open Main POS Host in the Windows Desktop (.exe) app to use offline Shop Wi-Fi LAN mode.'}
            </div>
          )}

          {/* QR Code Pairing Block */}
          {activeQrUrl ? (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-col items-center gap-3">
              <div className="bg-white p-3 border border-slate-200 rounded-xl shadow-xs">
                <QRCodeSVG value={activeQrUrl} size={172} level="M" />
              </div>
              <div className="text-center space-y-1">
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700">
                  <Wifi className="w-3.5 h-3.5" />
                  <span>
                    {transport === 'lan'
                      ? lang === 'my'
                        ? 'Shop Wi-Fi LAN ချိတ်ဆက်ရန် အသင့်ဖြစ်ပါပြီ'
                        : 'Ready on Shop Wi-Fi LAN'
                      : lang === 'my'
                        ? 'Cloud Live ချိတ်ဆက်ရန် အသင့်ဖြစ်ပါပြီ'
                        : 'Listening for phone scans live'}
                  </span>
                </div>
                {transport === 'cloud' && session?.shortCode && (
                  <div className="text-sm font-mono font-bold tracking-widest text-slate-900">
                    {session.shortCode}
                  </div>
                )}
                <p className="text-[11px] text-slate-500">
                  {lang === 'my'
                    ? 'ဖုန်းပုံမှန် Camera ဖြင့် ဤ QR ကို ဖတ်ပြီး Link ဖွင့်ပါ (Login ထပ်ဝင်ရန်မလိုပါ)။'
                    : 'Scan with your normal phone camera & open the link — no extra login needed.'}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-2 w-full">
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-lg cursor-pointer"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copied ? 'Copied' : 'Copy Link'}</span>
                </button>
                {transport === 'cloud' && (
                  <>
                    <button
                      type="button"
                      disabled={creating}
                      onClick={() => void onCreateCloudSession()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${creating ? 'animate-spin' : ''}`} />
                      <span>New QR</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void onStopCloudSession()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium bg-red-50 border border-red-200 hover:bg-red-100 text-red-700 rounded-lg cursor-pointer"
                    >
                      <StopCircle className="w-3.5 h-3.5" />
                      <span>Disconnect</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="bg-slate-50 border border-dashed border-slate-300 rounded-xl p-6 text-center space-y-3">
              <Smartphone className="w-8 h-8 text-slate-400 mx-auto" />
              <div className="text-xs text-slate-600">
                {lang === 'my'
                  ? 'ဖုန်းကင်မရာဖြင့် ချိတ်ဆက်ရန် Pairing QR Code ထုတ်ပေးပါ။'
                  : 'Generate a pairing QR code to connect your phone camera wirelessly.'}
              </div>
              <button
                type="button"
                disabled={creating || (transport === 'cloud' && !syncAuthorized)}
                onClick={() => void onCreateCloudSession()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white rounded-lg cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${creating ? 'animate-spin' : ''}`} />
                <span>
                  {creating
                    ? 'Creating...'
                    : lang === 'my'
                      ? 'Pairing QR ထုတ်မည်'
                      : 'Generate Pairing QR'}
                </span>
              </button>
            </div>
          )}

          {/* Live incoming scan feed */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold text-slate-700">
              {lang === 'my' ? 'လက်ခံရရှိပြီးသော Scans' : 'Recent Phone Scans'} ({recentScans.length})
            </div>
            {recentScans.length === 0 ? (
              <div className="px-3 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-500 text-center">
                {lang === 'my'
                  ? 'ဖုန်းမှ scan ဖတ်လိုက်သည်နှင့် ဤနေရာနှင့် Cart ထဲ တန်းရောက်ပါမည်။'
                  : 'Waiting for the first barcode scan from your phone...'}
              </div>
            ) : (
              <div className="space-y-1 max-h-36 overflow-y-auto">
                {recentScans.map((s) => (
                  <div
                    key={s.id}
                    className={`px-2.5 py-1.5 rounded-lg border text-[11px] flex items-center gap-2 ${
                      s.status === 'ok'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-amber-50 border-amber-200 text-amber-900'
                    }`}
                  >
                    {s.status === 'ok' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    )}
                    <span className="truncate font-medium flex-1">{s.message}</span>
                    <span className="font-mono text-[10px] opacity-75 shrink-0">{s.barcode}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Advanced HTTPS URL override for local Desktop .exe */}
          <div className="border-t border-slate-200 pt-2">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="text-[11px] text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              {showAdvanced ? 'Hide' : 'Show'} advanced scanner page URL
            </button>
            {showAdvanced && (
              <div className="mt-2 space-y-1">
                <input
                  type="url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  onBlur={() => setBaseUrl(saveScannerBaseUrl(baseUrl))}
                  placeholder="https://your-pos-domain.web.app"
                  className="w-full px-2.5 py-1.5 text-[11px] font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
                <p className="text-[10px] text-slate-500">
                  Mobile Safari &amp; Chrome require HTTPS to open live camera streams.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
