import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  CameraDevice,
  Html5Qrcode as Html5QrcodeInstance,
  Html5QrcodeSupportedFormats,
} from 'html5-qrcode';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Flashlight,
  Image as ImageIcon,
  Keyboard,
  RefreshCw,
  Send,
  Smartphone,
  Volume2,
  VolumeX,
  Wifi,
  Zap,
} from 'lucide-react';
import {
  parsePhoneScannerLocation,
  playScannerBeep,
  sendPhoneBarcodeScan,
  type ParsedScannerLink,
} from '../lib/phoneScanner';

type Html5QrcodeModule = typeof import('html5-qrcode');

let cachedQrPromise: Promise<Html5QrcodeModule> | null = null;
function loadQrModule(): Promise<Html5QrcodeModule> {
  if (!cachedQrPromise) {
    cachedQrPromise = import('html5-qrcode');
  }
  return cachedQrPromise;
}

function getFormats(mod: Html5QrcodeModule): Html5QrcodeSupportedFormats[] {
  const F = mod.Html5QrcodeSupportedFormats;
  return [
    F.CODE_128,
    F.EAN_13,
    F.EAN_8,
    F.UPC_A,
    F.UPC_E,
    F.CODE_39,
    F.CODE_93,
    F.ITF,
    F.CODABAR,
    F.QR_CODE,
    F.DATA_MATRIX,
  ];
}

interface SentScanItem {
  id: string;
  barcode: string;
  status: 'sending' | 'sent' | 'error';
  at: string;
  error?: string;
}

const NAME_STORAGE_KEY = 'akt_ass_phone_scanner_name_v1';

export function PhoneScannerView() {
  const reactId = useId().replace(/:/g, '');
  const readerId = `akt-remote-scanner-${reactId}`;
  const scannerRef = useRef<Html5QrcodeInstance | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastScanRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  const linkRef = useRef<ParsedScannerLink | null>(null);
  const nameRef = useRef<string>('Phone Scanner');

  const [link, setLink] = useState<ParsedScannerLink | null>(() =>
    parsePhoneScannerLocation({ hash: window.location.hash, search: window.location.search }),
  );
  const [scannerName, setScannerName] = useState<string>(() => {
    try {
      return localStorage.getItem(NAME_STORAGE_KEY) || 'Phone Scanner';
    } catch {
      return 'Phone Scanner';
    }
  });
  const [cameras, setCameras] = useState<CameraDevice[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [retryNonce, setRetryNonce] = useState(0);
  const [starting, setStarting] = useState(true);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [soundOn, setSoundOn] = useState(true);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [cooldownMs, setCooldownMs] = useState<number>(1300);
  const [manualCode, setManualCode] = useState('');
  const [sentLog, setSentLog] = useState<SentScanItem[]>([]);
  const [flashOk, setFlashOk] = useState<string | null>(null);
  const [totalSent, setTotalSent] = useState(0);

  linkRef.current = link;
  nameRef.current = scannerName;

  useEffect(() => {
    try {
      localStorage.setItem(NAME_STORAGE_KEY, scannerName.slice(0, 60));
    } catch {
      // ignore
    }
  }, [scannerName]);

  useEffect(() => {
    const onHash = () => {
      const parsed = parsePhoneScannerLocation({
        hash: window.location.hash,
        search: window.location.search,
      });
      if (parsed) setLink(parsed);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const stopCamera = useCallback(async () => {
    const inst = scannerRef.current;
    if (!inst) return;
    try {
      if (inst.isScanning) {
        await inst.stop();
      }
    } catch {
      // ignore stop race
    }
    try {
      inst.clear();
    } catch {
      // ignore clear errors
    }
    setTorchOn(false);
    setTorchSupported(false);
  }, []);

  const transmitBarcode = useCallback(
    async (rawBarcode: string, fromCamera = true) => {
      const activeLink = linkRef.current;
      const clean = rawBarcode.trim();
      if (!activeLink || !clean) return;

      if (fromCamera) {
        const now = Date.now();
        if (lastScanRef.current.code === clean && now - lastScanRef.current.at < cooldownMs) {
          return;
        }
        lastScanRef.current = { code: clean, at: now };
      }

      const tempId = `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const timeLabel = new Date().toLocaleTimeString('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });

      setSentLog((prev) =>
        [{ id: tempId, barcode: clean, status: 'sending' as const, at: timeLabel }, ...prev].slice(0, 20),
      );

      try {
        await sendPhoneBarcodeScan({
          link: activeLink,
          barcode: clean,
          scannerName: nameRef.current,
        });
        playScannerBeep(soundOn, true);
        setTotalSent((c) => c + 1);
        setFlashOk(clean);
        setTimeout(() => {
          setFlashOk((cur) => (cur === clean ? null : cur));
        }, 900);
        setSentLog((prev) =>
          prev.map((item) => (item.id === tempId ? { ...item, status: 'sent' } : item)),
        );
      } catch (err) {
        playScannerBeep(soundOn, false);
        const msg = err instanceof Error ? err.message : 'Send failed';
        setSentLog((prev) =>
          prev.map((item) =>
            item.id === tempId ? { ...item, status: 'error', error: msg } : item,
          ),
        );
      }
    },
    [cooldownMs, soundOn],
  );

  const handleDecoded = useCallback(
    (decodedText: string) => {
      // Allow re-pairing by scanning a new POS pairing QR code
      if (decodedText.includes('/phone-scanner#')) {
        try {
          const url = new URL(decodedText);
          const reparsed = parsePhoneScannerLocation({ hash: url.hash, search: url.search });
          if (reparsed) {
            setLink(reparsed);
            playScannerBeep(soundOn, true);
            return;
          }
        } catch {
          // treat as regular barcode
        }
      }
      void transmitBarcode(decodedText, true);
    },
    [soundOn, transmitBarcode],
  );

  const handleDecodedRef = useRef(handleDecoded);
  handleDecodedRef.current = handleDecoded;

  // Discover cameras once
  useEffect(() => {
    let active = true;
    const init = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setStarting(false);
        setCameraError(
          'Live camera requires HTTPS (or Chrome/Safari permission). You can still use "Photo" or manual barcode entry below.',
        );
        return;
      }
      try {
        const mod = await loadQrModule();
        const list = await mod.Html5Qrcode.getCameras();
        if (!active) return;
        setCameras(list);
        if (list.length > 0) {
          const back = list.find((c) => /back|rear|environment/i.test(c.label));
          setSelectedCameraId(back ? back.id : list[0].id);
        } else {
          setSelectedCameraId('__env__');
        }
      } catch {
        if (!active) return;
        setSelectedCameraId('__env__');
      }
    };
    void init();
    return () => {
      active = false;
      void stopCamera();
    };
  }, [stopCamera]);

  // Start live camera stream
  useEffect(() => {
    if (!selectedCameraId || !link) return;
    let cancelled = false;

    const start = async () => {
      setStarting(true);
      setCameraError(null);
      await stopCamera();
      if (cancelled) return;

      const el = document.getElementById(readerId);
      if (!el) return;

      const mod = await loadQrModule();
      if (cancelled) return;

      const inst = new mod.Html5Qrcode(readerId, {
        formatsToSupport: getFormats(mod),
        verbose: false,
      });
      scannerRef.current = inst;

      const cameraConfig: string | MediaTrackConstraints =
        selectedCameraId === '__env__' ? { facingMode: 'environment' } : selectedCameraId;

      try {
        await inst.start(
          cameraConfig,
          {
            fps: 15,
            qrbox: (vw, vh) => {
              const w = Math.max(200, Math.min(340, Math.floor(vw * 0.82)));
              const h = Math.max(120, Math.min(200, Math.floor(vh * 0.48)));
              return { width: w, height: h };
            },
            aspectRatio: 1.33,
          },
          (text) => handleDecodedRef.current(text),
          () => {
            // frame miss is normal
          },
        );
        if (!cancelled) {
          setStarting(false);
          try {
            const caps = inst.getRunningTrackCameraCapabilities();
            setTorchSupported(Boolean(caps.torchFeature?.().isSupported?.()));
          } catch {
            setTorchSupported(false);
          }
          if (cameras.length === 0) {
            try {
              const list = await mod.Html5Qrcode.getCameras();
              if (!cancelled && list.length > 0) setCameras(list);
            } catch {
              // ignore
            }
          }
        }
      } catch (err) {
        if (cancelled) return;
        setStarting(false);
        const msg = err instanceof Error ? err.message : String(err);
        if (/permission|denied|notallowed/i.test(msg)) {
          setCameraError(
            'Camera permission denied. Allow Camera access in your browser settings, then tap Retry.',
          );
        } else {
          setCameraError(
            `Could not start live camera (${msg}). Tap "Photo" or enter barcode manually.`,
          );
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCameraId, readerId, retryNonce, Boolean(link)]);

  const toggleTorch = async () => {
    const inst = scannerRef.current;
    if (!inst || !torchSupported) return;
    try {
      const next = !torchOn;
      await inst.applyVideoConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      // ignore unsupported torch errors
    }
  };

  const handleCycleCamera = () => {
    if (cameras.length < 2) return;
    const idx = cameras.findIndex((c) => c.id === selectedCameraId);
    const next = cameras[(idx + 1) % cameras.length];
    if (next) setSelectedCameraId(next.id);
  };

  const handlePhotoScan = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const wasScanning = Boolean(scannerRef.current?.isScanning);
      if (wasScanning) await stopCamera();
      const mod = await loadQrModule();
      const inst = new mod.Html5Qrcode(readerId, {
        formatsToSupport: getFormats(mod),
        verbose: false,
      });
      scannerRef.current = inst;
      const decoded = await inst.scanFile(file, false);
      handleDecoded(decoded);
      if (wasScanning) setRetryNonce((n) => n + 1);
    } catch {
      playScannerBeep(soundOn, false);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const val = manualCode.trim();
    if (!val) return;
    setManualCode('');
    void transmitBarcode(val, false);
  };

  const transportLabel = useMemo(() => {
    if (!link) return '';
    return link.transport === 'lan' ? 'Shop Wi-Fi LAN' : 'Cloud Live';
  }, [link]);

  if (!link) {
    return (
      <div className="min-h-screen bg-slate-950 text-white flex flex-col items-center justify-center p-6 text-center">
        <div className="w-16 h-16 rounded-2xl bg-teal-500/15 border border-teal-400/30 flex items-center justify-center mb-4">
          <Smartphone className="w-8 h-8 text-teal-400" />
        </div>
        <h1 className="text-xl font-bold mb-2">Phone Wireless Scanner</h1>
        <p className="text-sm text-slate-300 max-w-sm leading-relaxed mb-6">
          Open your POS screen, tap <strong>Phone Scanner</strong>, and scan the pairing QR code
          with your phone camera to beam barcodes straight into your cart.
        </p>
        <p className="text-xs text-slate-400 max-w-xs">
          PC POS ရှိ <strong>Phone Scanner</strong> ခလုတ်ကို နှိပ်ပြီး ပြသထားသော QR Code ကို
          ဖုန်းကင်မရာဖြင့် ဖတ်၍ ချိတ်ဆက်ပါ။
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-white flex flex-col">
      {/* Top Status Bar */}
      <header className="px-4 py-3 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-teal-600 flex items-center justify-center shrink-0">
            <Smartphone className="w-5 h-5 text-white" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold truncate">
                POS #{link.terminalId} Scanner
              </span>
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 shrink-0">
                <Wifi className="w-3 h-3" />
                {transportLabel}
              </span>
            </div>
            <div className="text-[11px] text-slate-400 flex items-center gap-2">
              {link.shortCode && (
                <span className="font-mono text-teal-300">Code: {link.shortCode}</span>
              )}
              <span className="font-mono">Sent: {totalSent}</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {torchSupported && (
            <button
              type="button"
              onClick={() => void toggleTorch()}
              title="Toggle flash"
              className={`p-2 rounded-lg border cursor-pointer ${
                torchOn
                  ? 'bg-amber-400 text-slate-950 border-amber-300'
                  : 'bg-slate-800 text-slate-200 border-slate-700'
              }`}
            >
              <Flashlight className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setSoundOn((v) => !v)}
            title={soundOn ? 'Mute beep' : 'Enable beep'}
            className="p-2 rounded-lg bg-slate-800 text-slate-200 border border-slate-700 cursor-pointer"
          >
            {soundOn ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Camera Viewport */}
      <div className="relative bg-black flex-1 min-h-[280px] flex items-center justify-center overflow-hidden">
        <div id={readerId} className="w-full h-full [&_video]:w-full [&_video]:h-full [&_video]:object-cover" />

        {flashOk && (
          <div className="absolute inset-0 bg-emerald-500/25 border-4 border-emerald-400 pointer-events-none flex items-center justify-center">
            <div className="px-4 py-2 rounded-xl bg-emerald-600 text-white font-mono text-sm font-bold shadow-lg flex items-center gap-2">
              <CheckCircle2 className="w-5 h-5" />
              <span>{flashOk}</span>
            </div>
          </div>
        )}

        {starting && !cameraError && (
          <div className="absolute inset-0 bg-slate-950/90 flex flex-col items-center justify-center gap-2 text-slate-300 text-xs">
            <Camera className="w-7 h-7 animate-pulse text-teal-400" />
            <span>Starting phone camera...</span>
          </div>
        )}

        {cameraError && (
          <div className="absolute inset-0 bg-slate-950 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertTriangle className="w-8 h-8 text-amber-400" />
            <p className="text-xs text-slate-200 max-w-xs leading-relaxed">{cameraError}</p>
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="px-4 py-2 text-xs font-semibold bg-teal-600 hover:bg-teal-700 text-white rounded-lg cursor-pointer"
            >
              Retry Camera
            </button>
          </div>
        )}

        {/* Quick Camera Toolbar */}
        <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {cameras.length > 1 && (
              <button
                type="button"
                onClick={handleCycleCamera}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900/85 border border-slate-700 text-white rounded-lg cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Switch</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setCooldownMs((ms) => (ms === 1300 ? 600 : 1300))}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium bg-slate-900/85 border border-slate-700 text-slate-200 rounded-lg cursor-pointer"
            >
              <Zap className="w-3.5 h-3.5 text-amber-400" />
              <span>{cooldownMs === 600 ? 'Fast' : 'Normal'}</span>
            </button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => void handlePhotoScan(e)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900/85 border border-slate-700 text-white rounded-lg cursor-pointer"
          >
            <ImageIcon className="w-3.5 h-3.5" />
            <span>Photo</span>
          </button>
        </div>
      </div>

      {/* Controls & Recent Scans */}
      <div className="bg-slate-900 border-t border-slate-800 p-3 space-y-3">
        <form onSubmit={handleManualSubmit} className="flex items-center gap-2">
          <div className="relative flex-1">
            <Keyboard className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={manualCode}
              onChange={(e) => setManualCode(e.target.value)}
              placeholder="Type barcode / SKU & send..."
              className="w-full pl-9 pr-3 py-2 text-xs bg-slate-950 border border-slate-700 rounded-lg text-white placeholder:text-slate-500 focus:outline-none focus:border-teal-500"
            />
          </div>
          <button
            type="submit"
            disabled={!manualCode.trim()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-teal-600 hover:bg-teal-700 disabled:opacity-40 text-white rounded-lg cursor-pointer shrink-0"
          >
            <Send className="w-3.5 h-3.5" />
            <span>Send</span>
          </button>
        </form>

        <div className="flex items-center gap-2 text-[11px] text-slate-400">
          <span>Device:</span>
          <input
            type="text"
            value={scannerName}
            onChange={(e) => setScannerName(e.target.value)}
            maxLength={40}
            className="flex-1 max-w-[180px] px-2 py-1 text-[11px] bg-slate-950 border border-slate-800 rounded text-slate-200"
          />
          <span className="ml-auto text-[10px] text-slate-500">
            Point &amp; beep to add to POS cart
          </span>
        </div>

        <div className="max-h-36 overflow-y-auto space-y-1">
          {sentLog.length === 0 ? (
            <div className="text-[11px] text-slate-500 text-center py-2">
              Ready — aim at a barcode to send it instantly to POS #{link.terminalId}.
            </div>
          ) : (
            sentLog.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px]"
              >
                <span className="font-mono text-white truncate">{item.barcode}</span>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[10px] text-slate-500 font-mono">{item.at}</span>
                  {item.status === 'sending' && (
                    <span className="text-amber-400">Sending...</span>
                  )}
                  {item.status === 'sent' && (
                    <span className="text-emerald-400 inline-flex items-center gap-0.5">
                      <CheckCircle2 className="w-3 h-3" /> Sent
                    </span>
                  )}
                  {item.status === 'error' && (
                    <button
                      type="button"
                      onClick={() => void transmitBarcode(item.barcode, false)}
                      className="text-red-400 hover:text-red-300 underline cursor-pointer"
                      title={item.error}
                    >
                      Retry
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
