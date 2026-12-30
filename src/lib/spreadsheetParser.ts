import * as XLSX from 'xlsx';

export interface ParsedSpreadsheet {
  headers: string[];
  rows: string[][];
  sheetName: string;
}

/**
 * Normalizes spreadsheet headers for resilient alias matching across Excel/CSV templates.
 */
export function normalizeSpreadsheetHeader(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\u1000-\u109f]+/g, ' ')
    .trim();
}

/**
 * Auto-maps column indices to canonical field keys using normalized alias lists.
 */
export function autoMapColumns<T extends string>(
  headers: readonly string[],
  aliases: Record<T, readonly string[]>,
): Partial<Record<T, number>> {
  const mapping: Partial<Record<T, number>> = {};
  const normalizedHeaders = headers.map(normalizeSpreadsheetHeader);

  (Object.keys(aliases) as T[]).forEach((field) => {
    const fieldAliases = aliases[field].map(normalizeSpreadsheetHeader);
    // Exact normalized match first
    const exactIdx = normalizedHeaders.findIndex((h) => h !== '' && fieldAliases.includes(h));
    if (exactIdx >= 0) {
      mapping[field] = exactIdx;
      return;
    }
    // Partial contains fallback (only for headers >= 3 chars to prevent accidental collisions)
    const fuzzyIdx = normalizedHeaders.findIndex(
      (h) => h.length >= 3 && fieldAliases.some((a) => a.length >= 3 && (h.includes(a) || a.includes(h))),
    );
    if (fuzzyIdx >= 0) {
      mapping[field] = fuzzyIdx;
    }
  });

  return mapping;
}

/**
 * Parses an ArrayBuffer from .xlsx, .xls, or .csv into a normalized string matrix.
 */
export function parseSpreadsheetBuffer(buffer: ArrayBuffer): ParsedSpreadsheet {
  const workbook = XLSX.read(buffer, { type: 'array' });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('The selected spreadsheet contains no sheets.');
  }
  const sheet = workbook.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
  if (!matrix.length) {
    throw new Error('The selected spreadsheet is empty.');
  }

  const headers = (matrix[0] || []).map((cell) => String(cell ?? '').trim());
  const rows = matrix
    .slice(1)
    .map((r) => headers.map((_, idx) => String((r || [])[idx] ?? '').trim()))
    .filter((r) => r.some((cell) => cell !== ''));

  return { headers, rows, sheetName };
}

/**
 * Reads a browser File (.xlsx, .xls, .csv) and parses its first sheet.
 */
export async function parseSpreadsheetFile(file: File): Promise<ParsedSpreadsheet> {
  const name = file.name.toLowerCase();
  if (!name.endsWith('.xlsx') && !name.endsWith('.xls') && !name.endsWith('.csv')) {
    throw new Error('Please upload an Excel (.xlsx / .xls) or CSV (.csv) file.');
  }
  const buf = await file.arrayBuffer();
  return parseSpreadsheetBuffer(buf);
}

/**
 * Exports rows to an Excel .xlsx file download (works in browser environments).
 */
export function downloadXlsxTemplate(
  filename: string,
  sheetName: string,
  headers: readonly string[],
  sampleRows: ReadonlyArray<ReadonlyArray<string | number>>,
): void {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([[...headers], ...sampleRows.map((r) => [...r])]);
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  XLSX.writeFile(wb, filename);
}
