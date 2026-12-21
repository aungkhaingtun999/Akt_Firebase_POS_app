import { useState } from 'react';
import { Check, Copy, ExternalLink, Monitor, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { buildCustomerDisplayUrl, sanitizeTerminalId } from '../lib/cfdChannel';

interface CustomerDisplayPairModalProps {
  storeId: string;
  terminalId: string;
  syncAuthorized: boolean;
  onChangeTerminal: (nextTerminalId: string) => void;
  onClose: () => void;
}

export function CustomerDisplayPairModal({
  storeId,
  terminalId,
  syncAuthorized,
  onChangeTerminal,
  onClose,
}: CustomerDisplayPairModalProps) {
  const [draftTerminal, setDraftTerminal] = useState(terminalId);
  const [copied, setCopied] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);

  const safeTerminal = sanitizeTerminalId(draftTerminal);
  const displayUrl = buildCustomerDisplayUrl(storeId, safeTerminal);

  const handleSaveTerminal = () => {
    const clean = saveAndReturn();
    onChangeTerminal(clean);
  };

  const saveAndReturn = () => {
    const clean = sanitizeTerminalId(draftTerminal);
    setDraftTerminal(clean);
    return clean;
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(displayUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleOpenWindow = () => {
    handleSaveTerminal();
    setPopupBlocked(false);
    try {
      const win = window.open(
        displayUrl,
        `akt_ass_cfd_${safeTerminal}`,
        'noopener,noreferrer,width=1024,height=720',
      );
      if (!win) setPopupBlocked(true);
    } catch {
      setPopupBlocked(true);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 p-4">
      <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden shadow-xl">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Monitor className="w-4 h-4 text-teal-700" />
            <h3 className="text-sm font-semibold text-slate-900">
              Customer-Facing Display (CFD)
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          <div>
            <label className="block text-[11px] font-medium text-slate-700 mb-1">
              Register / Terminal ID
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={draftTerminal}
                onChange={(e) => setDraftTerminal(e.target.value)}
                onBlur={handleSaveTerminal}
                placeholder="1"
                className="flex-1 px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
              />
              <button
                type="button"
                onClick={handleSaveTerminal}
                className="px-3 py-2 text-xs font-medium bg-slate-900 text-white hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Pair
              </button>
            </div>
            <p className="text-[10px] text-slate-500 mt-1">
              Each cashier terminal pairs with its own display URL (e.g., Terminal <code>1</code>,{' '}
              <code>2</code>, or <code>REG-A</code>).
            </p>
          </div>

          <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-col items-center gap-3">
            <div className="bg-white p-2.5 border border-slate-200 rounded-lg">
              <QRCodeSVG value={displayUrl} size={140} level="M" />
            </div>
            <div className="text-center space-y-0.5">
              <div className="text-xs font-semibold text-slate-900">
                Scan on Tablet / Customer Screen
              </div>
              <div className="text-[10px] text-slate-500 font-mono break-all px-2">
                {displayUrl}
              </div>
            </div>
          </div>

          <div
            className={`p-2.5 rounded-lg border text-[11px] ${
              syncAuthorized
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            {syncAuthorized ? (
              <span>
                <strong>Dual Sync Active:</strong> Instant local window sync + live Cloud
                Firestore streaming across LAN tablets/phones with auto-reconnect.
              </span>
            ) : (
              <span>
                <strong>Local Window Sync Mode:</strong> Cloud sync is currently locked for this
                account, so secondary browser windows on the same PC still update live instantly.
              </span>
            )}
          </div>

          {popupBlocked && (
            <div className="p-2.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 text-[11px]">
              Popup blocked by browser. Use <strong>Copy Display URL</strong> or scan the{' '}
              <strong>QR code</strong> on your customer screen instead.
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Copied Link' : 'Copy Display URL'}</span>
            </button>
            <button
              type="button"
              onClick={handleOpenWindow}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open Screen</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
