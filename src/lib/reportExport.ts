import * as XLSX from 'xlsx';
import type { StoreSettings } from '../types/erp';

export type ReportSectionKey =
  | 'pnl'
  | 'tax_discount'
  | 'period_comparison'
  | 'discount_audit'
  | 'tax_exempt_audit'
  | 'sales_by_category'
  | 'sales_by_cashier'
  | 'sales_hourly'
  | 'sales_monthly'
  | 'retail_wholesale'
  | 'daily'
  | 'products'
  | 'invoices'
  | 'payments'
  | 'expenses'
  | 'purchases'
  | 'customers'
  | 'suppliers'
  | 'ap_aging'
  | 'supplier_outflows'
  | 'inventory'
  | 'reorder'
  | 'expiry'
  | 'shifts';

export type PaperOrientation = 'portrait' | 'landscape';

export interface ExportSectionData {
  key: ReportSectionKey;
  label: string;
  sheetName: string;
  headers: string[];
  rows: (string | number)[][];
  alignRightCols?: number[];
  summaryNote?: string;
}

function sanitizeSheetName(raw: string, used: Set<string>): string {
  const base = (raw || 'Sheet')
    .replace(/[\\/*?:[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28) || 'Sheet';
  let candidate = base;
  let counter = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${counter})`;
    candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`;
    counter += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function estimateCharWidth(val: unknown): number {
  const s = String(val ?? '');
  let width = 0;
  for (const ch of s) {
    // Slightly widen Myanmar & non-ASCII glyphs so Excel never truncates headers/names
    width += ch.charCodeAt(0) > 127 ? 1.45 : 1.05;
  }
  return width;
}

function buildWorksheet(
  headers: string[],
  rows: (string | number)[][],
  title?: string,
  metaLine?: string,
): XLSX.WorkSheet {
  const aoa: (string | number)[][] = [];
  if (title) aoa.push([title]);
  if (metaLine) aoa.push([metaLine]);
  if (title || metaLine) aoa.push([]);
  aoa.push(headers);
  for (const r of rows) {
    aoa.push(r.map((cell) => (cell === undefined || cell === null ? '' : cell)));
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);

  // Merge banner title rows cleanly across all columns
  const maxCol = Math.max(0, headers.length - 1);
  if (maxCol > 0 && (title || metaLine)) {
    const merges: XLSX.Range[] = [];
    if (title) merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: maxCol } });
    if (metaLine) merges.push({ s: { r: 1, c: 0 }, e: { r: 1, c: maxCol } });
    ws['!merges'] = merges;
  }

  // Auto-size columns safely
  ws['!cols'] = headers.map((h, idx) => {
    let maxW = estimateCharWidth(h);
    for (const r of rows.slice(0, 400)) {
      const w = estimateCharWidth(r[idx]);
      if (w > maxW) maxW = w;
    }
    return { wch: Math.min(46, Math.max(11, Math.ceil(maxW + 3))) };
  });

  // Enable Excel AutoFilter on header row when data exists
  const headerRowIdx = title || metaLine ? (title && metaLine ? 3 : 2) : 0;
  if (headers.length > 0 && rows.length > 0) {
    const startRef = XLSX.utils.encode_cell({ r: headerRowIdx, c: 0 });
    const endRef = XLSX.utils.encode_cell({ r: headerRowIdx + rows.length, c: maxCol });
    ws['!autofilter'] = { ref: `${startRef}:${endRef}` };
  }

  return ws;
}

export function exportSectionsToExcel(options: {
  filename: string;
  title: string;
  store: StoreSettings;
  dateRangeLabel: string;
  note?: string;
  sections: ExportSectionData[];
}): void {
  const { filename, title, store, dateRangeLabel, note, sections } = options;
  if (sections.length === 0) return;

  const wb = XLSX.utils.book_new();
  const usedNames = new Set<string>();
  const exportedAt = new Date().toLocaleString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

  // Add Cover / Overview sheet when exporting multiple sections
  if (sections.length > 1) {
    const coverRows: (string | number)[][] = [
      ['Store Name', store.name + (store.nameMm ? ` (${store.nameMm})` : '')],
      ['Address', store.address || '—'],
      ['Phone', store.phone || '—'],
      ['Currency', store.currency],
      ['Date Range', dateRangeLabel],
      ['Exported At', exportedAt],
      ...(note?.trim() ? [['Notes', note.trim()]] : []),
      ['', ''],
      ['Included Sheets', 'Rows'],
      ...sections.map((s) => [s.label, s.rows.length]),
    ];
    const coverSheet = buildWorksheet(
      ['Report Field', 'Value'],
      coverRows,
      title,
      `${store.name} · ${dateRangeLabel}`,
    );
    const coverName = sanitizeSheetName('Overview', usedNames);
    XLSX.utils.book_append_sheet(wb, coverSheet, coverName);
  }

  for (const sec of sections) {
    const sheetName = sanitizeSheetName(sec.sheetName, usedNames);
    const meta = `${store.name} · ${dateRangeLabel} · Exported ${exportedAt}`;
    const safeRows =
      sec.rows.length > 0 ? sec.rows : [sec.headers.map((_, i) => (i === 0 ? 'No records in selected period' : ''))];
    const ws = buildWorksheet(sec.headers, safeRows, sec.label, meta);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
  }

  const finalName = filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`;
  XLSX.writeFile(wb, finalName);
}

let dynamicPageStyleEl: HTMLStyleElement | null = null;

/**
 * Triggers native vector A4 Print / Save as PDF with exact Portrait or Landscape @page size.
 * Works cleanly inside regular browsers, PWAs, iframes, and Electron — with crisp Myanmar Unicode text.
 */
export function triggerA4ReportPrint(orientation: PaperOrientation, documentTitle?: string): void {
  const prevTitle = document.title;
  if (documentTitle?.trim()) {
    document.title = documentTitle.trim();
  }

  if (!dynamicPageStyleEl) {
    dynamicPageStyleEl = document.createElement('style');
    dynamicPageStyleEl.id = 'nexora-dynamic-page-style';
    document.head.appendChild(dynamicPageStyleEl);
  }
  dynamicPageStyleEl.textContent = `@page { size: A4 ${orientation}; margin: 11mm; }`;

  // Give React one frame to flush the printable report DOM before opening print preview
  requestAnimationFrame(() => {
    setTimeout(() => {
      try {
        window.print();
      } finally {
        setTimeout(() => {
          document.title = prevTitle;
        }, 600);
      }
    }, 60);
  });
}
