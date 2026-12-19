import JsBarcode from 'jsbarcode';
import type { Product } from '../types/erp';

/**
 * Generates a deterministic scannable CODE128 barcode string for any inventory product.
 * Uses the product's existing barcode if valid, otherwise derives one cleanly from SKU / ID.
 */
export function resolveProductBarcode(product: Product): string {
  const existing = (product.barcode ?? '').trim().replace(/[^\x20-\x7E]/g, '');
  if (existing.length >= 3) {
    return existing.slice(0, 32);
  }
  const cleanSku = product.sku
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\-]/g, '');
  if (cleanSku.length >= 3) {
    return cleanSku.slice(0, 24);
  }
  // Stable fallback from product id
  const fallback = product.id.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12);
  return `NX-${fallback || 'ITEM'}`;
}

export interface BarcodeLabelRenderInput {
  code: string;
  productName: string;
  productNameMm?: string;
  categoryName: string;
  sku: string;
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
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

/**
 * Renders a crisp high-DPI printable barcode label PNG.
 * Strictly includes: Category, Product Name (+ optional Myanmar name), CODE128 Barcode, and Code/SKU.
 * Strictly omits any price information.
 */
export function renderBarcodeLabelDataUrl(input: BarcodeLabelRenderInput): string {
  const W = input.width ?? 600;
  const H = input.height ?? 360;
  const padX = Math.round(W * 0.06);
  const padY = Math.round(H * 0.08);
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
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, W - 2, H - 2);

  // 1. Category Name (top)
  let y = padY + 14;
  ctx.fillStyle = '#0F766E';
  ctx.font = `600 ${Math.round(H * 0.056)}px "DM Sans", "Noto Sans Myanmar", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(
    truncateText(ctx, (input.categoryName || 'GENERAL').toUpperCase(), maxTextW),
    W / 2,
    y,
  );

  // 2. Product Name (English)
  y += Math.round(H * 0.1);
  ctx.fillStyle = '#0F172A';
  ctx.font = `700 ${Math.round(H * 0.085)}px "Plus Jakarta Sans", "Noto Sans Myanmar", sans-serif`;
  ctx.fillText(truncateText(ctx, input.productName, maxTextW), W / 2, y);

  // 3. Optional Myanmar Name
  const showMm = Boolean(input.includeMyanmarName && input.productNameMm?.trim());
  if (showMm) {
    y += Math.round(H * 0.088);
    ctx.fillStyle = '#334155';
    ctx.font = `500 ${Math.round(H * 0.068)}px "Noto Sans Myanmar", "DM Sans", sans-serif`;
    ctx.fillText(truncateText(ctx, input.productNameMm!.trim(), maxTextW), W / 2, y);
  }

  // 4. Barcode bars rendered to an offscreen canvas via JsBarcode
  const barcodeTop = y + Math.round(H * 0.065);
  const footerHeight = Math.round(H * 0.115);
  const availBarH = Math.max(70, H - barcodeTop - footerHeight - padY);

  const barCanvas = document.createElement('canvas');
  JsBarcode(barCanvas, input.code, {
    format: 'CODE128',
    displayValue: false,
    lineColor: '#000000',
    background: '#FFFFFF',
    width: Math.max(2, Math.round(W / 220)),
    height: availBarH,
    margin: 4,
  });

  const drawW = Math.min(maxTextW, barCanvas.width);
  const drawH = availBarH;
  const drawX = Math.round((W - drawW) / 2);
  ctx.drawImage(barCanvas, drawX, barcodeTop, drawW, drawH);

  // 5. Barcode code + SKU (NO PRICE)
  const footerY = barcodeTop + drawH + Math.round(footerHeight * 0.56);
  ctx.fillStyle = '#0F172A';
  ctx.font = `600 ${Math.round(H * 0.064)}px "JetBrains Mono", ui-monospace, monospace`;
  ctx.fillText(truncateText(ctx, input.code, maxTextW), W / 2, footerY);

  if (input.sku && input.sku.trim().toUpperCase() !== input.code.trim().toUpperCase()) {
    ctx.fillStyle = '#64748B';
    ctx.font = `500 ${Math.round(H * 0.045)}px "JetBrains Mono", ui-monospace, monospace`;
    ctx.fillText(
      truncateText(ctx, `SKU: ${input.sku}`, maxTextW),
      W / 2,
      Math.min(H - 12, footerY + Math.round(H * 0.068)),
    );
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
