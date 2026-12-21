import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  CameraDevice,
  Html5Qrcode as Html5QrcodeInstance,
  Html5QrcodeSupportedFormats,
} from 'html5-qrcode';
import {
  Camera,
  CheckCircle2,
  Image as ImageIcon,
  RefreshCw,
  Volume2,
  VolumeX,
  X,
  AlertTriangle,
} from 'lucide-react';
import type { LanguageCode } from '../types/erp';

export interface ScanFeedback {
  code: string;
  message: string;
  status: 'ok' | 'warn';
}

interface CameraBarcodeScannerModalProps {
  title?: string;
  subtitle?: string;
  mode?: 'single' | 'continuous';
  lang?: LanguageCode;
  onScan: (code: string) => ScanFeedback | void;
  onClose: () => void;
}

type Html5QrcodeModule = typeof import('html5-qrcode');

let cachedQrModulePromise: Promise<Html5QrcodeModule> | null = null;
function loadQrModule(): Promise<Html5QrcodeModule> {
  if (!cachedQrModulePromise) {
    cachedQrModulePromise = import('html5-qrcode');
  }
  return cachedQrModulePromise;
}

function getSupportedFormats(mod: Html5QrcodeModule): Html5QrcodeSupportedFormats[] {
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

function playBeep(enabled: boolean, ok = true) {
  if (!enabled) return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = ok ? 'sine' : 'triangle';
    osc.frequency.value = ok ? 1050 : 320;
    gain.gain.value = 0.09;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (ok ? 0.09 : 0.18));
    osc.onended = () => {
      void ctx.close().catch(() => {});
    };
  } catch {
    // ignore audio errors
  }
  try {
    if (navigator.vibrate) navigator.vibrate(ok ? 55 : [80, 40, 80]);
  } catch {
    // ignore vibrate errors
  }
}

export function CameraBarcodeScannerModal({
  title,
  subtitle,
  mode = 'single',
  lang = 'en',
  onScan,
  onClose,
}: CameraBarcodeScannerModalProps) {
  const reactId = useId().replace(/:/g, '');
  const readerId = `akt-camera-reader-${reactId}`;
  const scannerRef = useRef<Html5QrcodeInstance | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastScanRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  const closedRef = useRef(false);
  const onScanRef = useRef(onScan);
  const onCloseRef = useRef(onClose);
  onScanRef.current = onScan;
  onCloseRef.current = onClose;

  const [cameras, setCameras] = useState<CameraDevice[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [retryNonce, setRetryNonce] = useState(0);
  const [starting, setStarting] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [soundOn, setSoundOn] = useState(true);
  const [scanCount, setScanCount] = useState(0);
  const [lastFeedback, setLastFeedback] = useState<ScanFeedback | null>(null);

  const stopScanner = useCallback(async () => {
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
  }, []);

  const handleDecoded = useCallback(
    (rawText: string) => {
      if (closedRef.current) return;
      const code = rawText.trim();
      if (!code) return;

      const now = Date.now();
      // Cooldown prevents accidental multi-adds while holding a barcode steady in front of camera
      if (lastScanRef.current.code === code && now - lastScanRef.current.at < 1500) {
        return;
      }
      lastScanRef.current = { code, at: now };

      const feedback = onScanRef.current(code);
      const isOk = !feedback || feedback.status === 'ok';
      playBeep(soundOn, isOk);
      setScanCount((c) => c + 1);
      setLastFeedback(
        feedback ?? {
          code,
          message: code,
          status: 'ok',
        },
      );

      if (mode === 'single') {
        closedRef.current = true;
        void stopScanner().finally(() => {
          onCloseRef.current();
        });
      }
    },
    [mode, soundOn, stopScanner],
  );

  // Discover cameras once on mount
  useEffect(() => {
    closedRef.current = false;
    let active = true;

    const init = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setStarting(false);
        setErrorMsg(
          lang === 'my'
            ? 'ဤ browser တွင် camera အသုံးပြုခွင့် မပံ့ပိုးပါ (HTTPS သို့မဟုတ် Scan from Image ကိုသုံးပါ)။'
            : 'Camera access is unavailable in this browser. Ensure HTTPS or use "Scan Image".',
        );
        return;
      }

      try {
        const mod = await loadQrModule();
        const list = await mod.Html5Qrcode.getCameras();
        if (!active) return;
        setCameras(list);
        if (list.length > 0) {
          // Prefer rear camera on phones/tablets
          const back = list.find((c) => /back|rear|environment/i.test(c.label));
          setSelectedCameraId(back ? back.id : list[0].id);
        } else {
          setSelectedCameraId('__env__');
        }
      } catch {
        if (!active) return;
        // Fallback to facingMode environment constraint even if enumerateDevices failed prior to permission
        setSelectedCameraId('__env__');
      }
    };

    void init();
    return () => {
      active = false;
      closedRef.current = true;
      void stopScanner();
    };
  }, [lang, stopScanner]);

  // Start / restart scanner when selected camera changes
  useEffect(() => {
    if (!selectedCameraId) return;
    let cancelled = false;

    const start = async () => {
      setStarting(true);
      setErrorMsg(null);
      await stopScanner();
      if (cancelled || closedRef.current) return;

      const el = document.getElementById(readerId);
      if (!el) return;

      const mod = await loadQrModule();
      if (cancelled || closedRef.current) return;

      const inst = new mod.Html5Qrcode(readerId, {
        formatsToSupport: getSupportedFormats(mod),
        verbose: false,
      });
      scannerRef.current = inst;

      const cameraConfig: string | MediaTrackConstraints =
        selectedCameraId === '__env__' ? { facingMode: 'environment' } : selectedCameraId;

      try {
        await inst.start(
          cameraConfig,
          {
            fps: 12,
            qrbox: (vw, vh) => {
              const w = Math.max(180, Math.min(340, Math.floor(vw * 0.8)));
              const h = Math.max(120, Math.min(220, Math.floor(vh * 0.52)));
              return { width: w, height: h };
            },
            aspectRatio: 1.5,
          },
          (decoded) => handleDecoded(decoded),
          () => {
            // frame decode miss is normal — ignore silently
          },
        );
        if (!cancelled) {
          setStarting(false);
          // Re-enumerate labels once permission has been granted
          if (cameras.length === 0) {
            try {
              const refreshed = await mod.Html5Qrcode.getCameras();
              if (!cancelled && refreshed.length > 0) setCameras(refreshed);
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
          setErrorMsg(
            lang === 'my'
              ? 'Camera ခွင့်ပြုချက် ပိတ်ထားပါသည်။ Browser address bar မှ Camera Allow ပေးပြီး ပြန်ဖွင့်ပါ။'
              : 'Camera permission denied. Please allow camera access in your browser settings and retry.',
          );
        } else if (/notfound|no.*camera|device/i.test(msg)) {
          setErrorMsg(
            lang === 'my'
              ? 'Camera မတွေ့ပါ — "Scan Image" ဖြင့် ဓာတ်ပုံမှ barcode ဖတ်နိုင်ပါသည်။'
              : 'No camera detected. You can still upload a barcode photo using "Scan Image".',
          );
        } else {
          setErrorMsg(
            lang === 'my'
              ? `Camera ဖွင့်မရပါ (${msg})။ "Scan Image" ဖြင့် စမ်းကြည့်ပါ။`
              : `Could not start camera (${msg}). Try "Scan Image" instead.`,
          );
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCameraId, readerId, retryNonce]);

  const handleCycleCamera = () => {
    if (cameras.length < 2) return;
    const idx = cameras.findIndex((c) => c.id === selectedCameraId);
    const next = cameras[(idx + 1) % cameras.length];
    if (next) setSelectedCameraId(next.id);
  };

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg(null);
    try {
      let inst = scannerRef.current;
      const wasScanning = Boolean(inst?.isScanning);
      if (inst && wasScanning) {
        await stopScanner();
      }
      const mod = await loadQrModule();
      inst = new mod.Html5Qrcode(readerId, {
        formatsToSupport: getSupportedFormats(mod),
        verbose: false,
      });
      scannerRef.current = inst;
      const decoded = await inst.scanFile(file, false);
      handleDecoded(decoded);
      if (mode === 'continuous' && wasScanning && !closedRef.current) {
        setRetryNonce((n) => n + 1);
      }
    } catch {
      playBeep(soundOn, false);
      setLastFeedback({
        code: '',
        message:
          lang === 'my'
            ? 'ဓာတ်ပုံထဲတွင် Barcode/QR မတွေ့ပါ။ ပိုမိုကြည်လင်သောပုံ ရွေးပါ။'
            : 'No readable barcode or QR found in that image.',
        status: 'warn',
      });
    }
  };

  const handleClose = () => {
    closedRef.current = true;
    void stopScanner().finally(() => onClose());
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/75 p-3 sm:p-4">
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-lg overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-teal-50 border border-teal-200 text-teal-700 flex items-center justify-center shrink-0">
              <Camera className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-slate-900 truncate">
                {title ||
                  (lang === 'my' ? 'Camera ဖြင့် Barcode ဖတ်ရန်' : 'Camera Barcode Scanner')}
              </h3>
              <p className="text-[11px] text-slate-500 truncate">
                {subtitle ||
                  (mode === 'continuous'
                    ? lang === 'my'
                      ? 'ပစ္စည်းများကို ဆက်တိုက် scan ဖတ်နိုင်ပါသည်'
                      : 'Continuous mode — scans add items straight to cart'
                    : lang === 'my'
                      ? 'Barcode / QR Code ကို လေးထောင့်ကွက်ထဲ ချိန်ထားပါ'
                      : 'Point camera at Barcode or QR code')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setSoundOn((v) => !v)}
              title={soundOn ? 'Mute beep' : 'Enable beep'}
              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg cursor-pointer"
            >
              {soundOn ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close scanner"
              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Camera Viewport */}
        <div className="bg-slate-950 relative min-h-[260px] flex items-center justify-center overflow-hidden">
          <div id={readerId} className="w-full [&_video]:w-full [&_video]:object-cover" />

          {starting && !errorMsg && (
            <div className="absolute inset-0 bg-slate-950/90 flex flex-col items-center justify-center gap-2 text-slate-300 text-xs">
              <Camera className="w-6 h-6 animate-pulse text-teal-400" />
              <span>{lang === 'my' ? 'Camera ဖွင့်နေပါသည်...' : 'Starting camera...'}</span>
            </div>
          )}

          {errorMsg && (
            <div className="absolute inset-0 bg-slate-950 flex flex-col items-center justify-center gap-3 p-6 text-center">
              <AlertTriangle className="w-7 h-7 text-amber-400" />
              <p className="text-xs text-slate-200 max-w-xs leading-relaxed">{errorMsg}</p>
              <button
                type="button"
                onClick={() => setRetryNonce((n) => n + 1)}
                className="px-3 py-1.5 text-xs font-medium bg-white/10 hover:bg-white/20 text-white border border-white/20 rounded-lg cursor-pointer"
              >
                {lang === 'my' ? 'ပြန်ကြိုးစားမည်' : 'Retry Camera'}
              </button>
            </div>
          )}

          {mode === 'continuous' && scanCount > 0 && (
            <div className="absolute top-3 right-3 px-2.5 py-1 rounded-full bg-emerald-600/90 text-white text-[11px] font-mono font-bold shadow">
              {scanCount} scanned
            </div>
          )}
        </div>

        {/* Last Scan Feedback */}
        {lastFeedback && (
          <div
            className={`px-4 py-2.5 border-t text-xs flex items-center gap-2 ${
              lastFeedback.status === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            {lastFeedback.status === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            )}
            <div className="min-w-0 flex-1 truncate">
              <span className="font-medium">{lastFeedback.message}</span>
              {lastFeedback.code && (
                <span className="ml-2 font-mono text-[10px] opacity-75">{lastFeedback.code}</span>
              )}
            </div>
          </div>
        )}

        {/* Footer Controls */}
        <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {cameras.length > 1 && (
              <>
                <select
                  value={selectedCameraId}
                  onChange={(e) => setSelectedCameraId(e.target.value)}
                  className="max-w-[160px] px-2 py-1.5 text-[11px] bg-white border border-slate-200 rounded-lg truncate"
                >
                  {cameras.map((cam, idx) => (
                    <option key={cam.id} value={cam.id}>
                      {cam.label || `Camera ${idx + 1}`}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={handleCycleCamera}
                  title="Switch camera"
                  className="p-1.5 text-slate-600 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              </>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              onChange={(e) => void handleImageUpload(e)}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
            >
              <ImageIcon className="w-3.5 h-3.5" />
              <span>{lang === 'my' ? 'ပုံမှဖတ်မည်' : 'Scan Image'}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleClose}
            className="px-3.5 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            {mode === 'continuous'
              ? lang === 'my'
                ? 'ပြီးပါပြီ'
                : 'Done'
              : lang === 'my'
                ? 'ပိတ်မည်'
                : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  );
}
