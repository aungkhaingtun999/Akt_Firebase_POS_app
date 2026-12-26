import { useMemo, useState } from 'react';
import { CheckSquare, FileDown, FileSpreadsheet, Printer, Square, X } from 'lucide-react';
import type {
  ExportSectionData,
  PaperOrientation,
  ReportSectionKey,
} from '../lib/reportExport';

interface ReportExportModalProps {
  sections: ExportSectionData[];
  defaultSelectedKeys: ReportSectionKey[];
  dateRangeLabel: string;
  initialTitle: string;
  onExportExcel: (opts: {
    selectedKeys: ReportSectionKey[];
    title: string;
    note: string;
  }) => void;
  onPrintOrPdf: (opts: {
    selectedKeys: ReportSectionKey[];
    title: string;
    note: string;
    orientation: PaperOrientation;
    preparedBy: string;
  }) => void;
  onClose: () => void;
}

export function ReportExportModal({
  sections,
  defaultSelectedKeys,
  dateRangeLabel,
  initialTitle,
  onExportExcel,
  onPrintOrPdf,
  onClose,
}: ReportExportModalProps) {
  const [selected, setSelected] = useState<Set<ReportSectionKey>>(
    () => new Set(defaultSelectedKeys),
  );
  const [title, setTitle] = useState(initialTitle);
  const [preparedBy, setPreparedBy] = useState('');
  const [note, setNote] = useState('');
  const [orientation, setOrientation] = useState<PaperOrientation>('landscape');

  const toggle = (key: ReportSectionKey) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectedKeys = useMemo(
    () => sections.filter((s) => selected.has(s.key)).map((s) => s.key),
    [sections, selected],
  );
  const totalRows = useMemo(
    () => sections.filter((s) => selected.has(s.key)).reduce((acc, s) => acc + s.rows.length, 0),
    [sections, selected],
  );

  const selectAll = () => setSelected(new Set(sections.map((s) => s.key)));
  const selectCore = () =>
    setSelected(
      new Set<ReportSectionKey>([
        'pnl',
        'tax_discount',
        'period_comparison',
        'retail_wholesale',
        'daily',
        'products',
        'sales_by_category',
        'sales_by_cashier',
        'payments',
        'expenses',
      ]),
    );
  const selectNone = () => setSelected(new Set());

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 p-4 print:hidden">
      <div className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden shadow-xl">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Custom Report Export & A4 Print (Excel / PDF / Printer)
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Period: <span className="font-mono">{dateRangeLabel}</span> · ကိုယ်လိုတဲ့ အချက်အလက်တွေပဲ ရွေးထုတ်နိုင်ပါသည်
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto p-5 space-y-4 text-xs">
          {/* Title & Meta */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                Report Title
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                Prepared By (Optional, for A4 footer)
              </label>
              <input
                type="text"
                value={preparedBy}
                onChange={(e) => setPreparedBy(e.target.value)}
                placeholder="e.g. Store Manager"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                PDF / A4 Paper Orientation
              </label>
              <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 border border-slate-200 rounded-lg">
                <button
                  type="button"
                  onClick={() => setOrientation('portrait')}
                  className={`py-1.5 text-[11px] font-medium rounded-md cursor-pointer ${
                    orientation === 'portrait'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  A4 Portrait (ဒေါင်လိုက်)
                </button>
                <button
                  type="button"
                  onClick={() => setOrientation('landscape')}
                  className={`py-1.5 text-[11px] font-medium rounded-md cursor-pointer ${
                    orientation === 'landscape'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  A4 Landscape (အလျားလိုက်)
                </button>
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-700 mb-1">
                Note / Remark (Optional)
              </label>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Printed for monthly review..."
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              />
            </div>
          </div>

          {/* Section Picker */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-slate-800">
                Select Data Sections ({selectedKeys.length}/{sections.length} selected · {totalRows} rows)
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={selectAll}
                  className="px-2 py-1 text-[10px] font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded cursor-pointer"
                >
                  All
                </button>
                <button
                  type="button"
                  onClick={selectCore}
                  className="px-2 py-1 text-[10px] font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded cursor-pointer"
                >
                  Core P&L
                </button>
                <button
                  type="button"
                  onClick={selectNone}
                  className="px-2 py-1 text-[10px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded cursor-pointer"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {sections.map((sec) => {
                const checked = selected.has(sec.key);
                return (
                  <button
                    key={sec.key}
                    type="button"
                    onClick={() => toggle(sec.key)}
                    className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border text-left transition-colors cursor-pointer ${
                      checked
                        ? 'bg-teal-50 border-teal-300 text-teal-950'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {checked ? (
                        <CheckSquare className="w-4 h-4 text-teal-700 shrink-0" />
                      ) : (
                        <Square className="w-4 h-4 text-slate-300 shrink-0" />
                      )}
                      <span className="font-medium truncate">{sec.label}</span>
                    </div>
                    <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-white/80 border border-slate-200 text-slate-600 shrink-0">
                      {sec.rows.length} rows
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-600 leading-relaxed">
            <strong>Excel (.xlsx):</strong> Creates a multi-sheet workbook with proper numbers for formulas & filtering.
            <br />
            <strong>PDF / Print A4:</strong> Opens a crisp, Myanmar-Unicode-safe A4 layout. Choose{' '}
            <strong>Destination: Save as PDF</strong> to save a PDF file, or select your regular office printer to print.
          </div>
        </div>

        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={selectedKeys.length === 0}
            onClick={() =>
              onExportExcel({
                selectedKeys,
                title: title.trim() || initialTitle,
                note: note.trim(),
              })
            }
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Save Excel (.xlsx)</span>
          </button>
          <button
            type="button"
            disabled={selectedKeys.length === 0}
            onClick={() =>
              onPrintOrPdf({
                selectedKeys,
                title: title.trim() || initialTitle,
                note: note.trim(),
                orientation,
                preparedBy: preparedBy.trim(),
              })
            }
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-100 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            <FileDown className="w-3.5 h-3.5" />
            <span>Save PDF</span>
          </button>
          <button
            type="button"
            disabled={selectedKeys.length === 0}
            onClick={() =>
              onPrintOrPdf({
                selectedKeys,
                title: title.trim() || initialTitle,
                note: note.trim(),
                orientation,
                preparedBy: preparedBy.trim(),
              })
            }
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print A4</span>
          </button>
        </div>
      </div>
    </div>
  );
}
