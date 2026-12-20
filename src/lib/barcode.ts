import JsBarcode from 'jsbarcode';
import type { Product } from '../types/erp';

type JsBarcodeCallable = (
  element: HTMLCanvasElement,
  data: string,
  options?: JsBarcode.Options,
) => void;

function getJsBarcode(): JsBarcodeCallable {
  const mod: unknown = JsBarcode;
  if (typeof mod === 'function') return mod as JsBarcodeCallable;
  if (mod && typeof mod === 'object' && 'default' in mod) {
    const def = (mod as { default?: unknown }).default;
    if (typeof def === 'function') return def as JsBarcodeCallable;
  }
  if (typeof window !== 'undefined') {
    const winFn = (window as unknown as { JsBarcode?: unknown }).JsBarcode;
    if (typeof winFn === 'function') return winFn as JsBarcodeCallable;
  }
  throw new Error('Barcode encoder library failed to load.');
}

function sanitizeCode128(raw: string): string {
  return raw
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeStrictBarcode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}

/**
 * Generates a deterministic scannable CODE128 barcode string for any inventory product.
 * Uses the product's existing barcode if valid, otherwise derives one cleanly from SKU / ID.
 */
export function resolveProductBarcode(product: Partial<Product> & { id?: string }): string {
  const existing = sanitizeCode128(String(product.barcode ?? ''));
  if (existing.length >= 3) {
    return existing.slice(0, 32);
  }
  const cleanSku = sanitizeStrictBarcode(String(product.sku ?? ''));
  if (cleanSku.length >= 3) {
    return cleanSku.slice(0, 24);
  }
  const fallback = String(product.id ?? '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .slice(0, 12);
  return `NX-${fallback || 'ITEM'}`;
}

export interface BarcodeLabelRenderInput {
  code: string;
  productName: string;
  productNameMm?: string;
  categoryName: string;
  sku?: string;
  includeMyanmarName?: boolean;
  /** Width / height in pixels at high DPI (e.g., 600x360 for 50x30mm) */
  width?: number;
  height?: number;
}

function truncateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  const safe = text.trim();
  if (!safe) return '';
  if (ctx.measureText(safe).width <= maxWidth) return safe;
  let out = safe;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function drawCode128Canvas(
  code: string,
  maxBarW: number,
  barH: number,
): { canvas: HTMLCanvasElement; usedCode: string } {
  const encoder = getJsBarcode();
  const candidates = [
    sanitizeCode128(code),
    sanitizeStrictBarcode(code),
  ].filter((c, idx, arr) => c.length > 0 && arr.indexOf(c) === idx);

  if (candidates.length === 0) {
    candidates.push('NX-ITEM');
  }

  let lastErr: unknown = null;
  for (const candidate of candidates) {
    try {
      // Measure exact module count at 1px/module to pick the sharpest integer bar width
      const probe = document.createElement('canvas');
      encoder(probe, candidate, {
        format: 'CODE128',
        displayValue: false,
        width: 1,
        height: 10,
        margin: 0,
      });
      const modules = Math.max(1, probe.width);
      const barWidth = Math.max(1, Math.min(4, Math.floor(maxBarW / modules)));

      const barCanvas = document.createElement('canvas');
      encoder(barCanvas, candidate, {
        format: 'CODE128',
        displayValue: false,
        lineColor: '#000000',
        background: '#FFFFFF',
        width: barWidth,
        height: barH,
        margin: 0,
      });
      return { canvas: barCanvas, usedCode: candidate };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Invalid barcode value.');
}

/**
 * Renders a crisp high-DPI printable barcode label PNG.
 * Strictly includes: Category, Product Name (+ optional Myanmar name), CODE128 Barcode, and Code/SKU.
 * Strictly omits any price information.
 */
export function renderBarcodeLabelDataUrl(input: BarcodeLabelRenderInput): string {
  const W = input.width ?? 600;
  const H = input.height ?? 360;
  const padX = Math.round(W * 0.046);
  const topPad = Math.round(H * 0.039);
  const bottomPad = Math.round(H * 0.033);
  const maxTextW = W - padX * 2;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize canvas for barcode generation.');
  }

  // White label surface with subtle hairline border
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#CBD5E1';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, W - 2, H - 2);

  // 1. Category Name (prominent header with thin bottom rule for thermal & screen clarity)
  const catText = (input.categoryName || 'General').trim();
  const hasMyanmarCat = /[\u1000-\u109F]/.test(catText);
  const catDisplay = hasMyanmarCat ? catText : catText.toUpperCase();
  const catFontPx = Math.round(H * 0.056);
  const catY = topPad + Math.round(catFontPx * 0.8);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#0F766E';
  ctx.font = `700 ${catFontPx}px "DM Sans", "Noto Sans Myanmar", sans-serif`;
  ctx.fillText(truncateText(ctx, catDisplay, maxTextW), W / 2, catY);

  const ruleY = catY + Math.round(catFontPx * 0.86);
  ctx.strokeStyle = '#CCFBF1';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(padX, ruleY);
  ctx.lineTo(W - padX, ruleY);
  ctx.stroke();

  // 2. Product Name (English / primary)
  const nameFontPx = Math.round(H * 0.072);
  let y = ruleY + Math.round(nameFontPx * 0.86);
  ctx.fillStyle = '#0F172A';
  ctx.font = `700 ${nameFontPx}px "Plus Jakarta Sans", "Noto Sans Myanmar", sans-serif`;
  ctx.fillText(
    truncateText(ctx, input.productName || 'Unnamed Product', maxTextW),
    W / 2,
    y,
  );

  // 3. Optional Myanmar Name (extra vertical clearance for Myanmar ascenders/descenders)
  const showMm = Boolean(input.includeMyanmarName && input.productNameMm?.trim());
  if (showMm) {
    const mmFontPx = Math.round(H * 0.058);
    y += Math.round(H * 0.083);
    ctx.fillStyle = '#334155';
    ctx.font = `500 ${mmFontPx}px "Noto Sans Myanmar", "DM Sans", sans-serif`;
    ctx.fillText(truncateText(ctx, input.productNameMm!.trim(), maxTextW), W / 2, y);
  }

  // 4. Compute footer & barcode vertical space cleanly with zero overlap
  const cleanSku = String(input.sku ?? '').trim();
  const safeCodeInput = sanitizeCode128(input.code) || 'NX-ITEM';
  const showSku = Boolean(
    cleanSku && cleanSku.toUpperCase() !== safeCodeInput.toUpperCase(),
  );
  const codeFontPx = Math.round(H * 0.058);
  const skuFontPx = Math.round(H * 0.042);
  const footerBlockH = showSku
    ? Math.round(codeFontPx + skuFontPx + H * 0.05)
    : Math.round(codeFontPx + H * 0.032);

  const barcodeTop = y + Math.round(H * (showMm ? 0.068 : 0.072));
  const barcodeBottom = H - bottomPad - footerBlockH;
  const availBarH = Math.max(64, barcodeBottom - barcodeTop);

  // 5. Render razor-sharp CODE128 bars with quiet zone on both sides
  const quietPx = Math.max(12, Math.round(W * 0.04));
  const maxBarW = Math.max(120, maxTextW - quietPx * 2);
  const { canvas: barCanvas, usedCode } = drawCode128Canvas(
    safeCodeInput,
    maxBarW,
    availBarH,
  );

  const drawW = Math.min(maxBarW, barCanvas.width);
  const drawX = Math.round((W - drawW) / 2);

  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(barCanvas, drawX, barcodeTop, drawW, availBarH);
  ctx.restore();

  // 6. Barcode value + optional SKU (strictly NO PRICE)
  const codeY = barcodeTop + availBarH + Math.round(codeFontPx * 0.92);
  ctx.fillStyle = '#0F172A';
  ctx.font = `600 ${codeFontPx}px "JetBrains Mono", ui-monospace, monospace`;
  ctx.fillText(truncateText(ctx, usedCode, maxTextW), W / 2, codeY);

  if (showSku && cleanSku.toUpperCase() !== usedCode.toUpperCase()) {
    const skuY = Math.min(
      H - bottomPad - Math.round(skuFontPx * 0.45),
      codeY + Math.round(skuFontPx + H * 0.02),
    );
    ctx.fillStyle = '#64748B';
    ctx.font = `500 ${skuFontPx}px "JetBrains Mono", ui-monospace, monospace`;
    ctx.fillText(truncateText(ctx, `SKU: ${cleanSku}`, maxTextW), W / 2, skuY);
  }

  return canvas.toDataURL('image/png');
}

export function downloadDataUrl(dataUrl: string, filename: string): void {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}
