import type { CurrencyCode, PaymentMethod, SplitPaymentPart } from '../types/erp';

export function formatMoney(amount: number, currency: CurrencyCode = 'MMK'): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  if (currency === 'MMK') {
    return `${Math.round(safe).toLocaleString('en-US')} Ks`;
  }
  if (currency === 'THB') {
    return `฿${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return `$${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatNumber(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return safe.toLocaleString('en-US');
}

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function generateDocCode(prefix: string): string {
  const now = new Date();
  const datePart = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${datePart}-${rand}`;
}

export function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

export function formatTimestamp(ts: unknown): string {
  if (!ts) return '—';
  if (typeof ts === 'object' && ts !== null && 'seconds' in ts) {
    const secs = (ts as { seconds: number }).seconds;
    return new Date(secs * 1000).toLocaleString('en-GB', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  if (typeof ts === 'number') {
    return new Date(ts).toLocaleString('en-GB', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return '—';
}

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: 'Cash',
  kbzpay: 'KBZPay',
  wavepay: 'WavePay',
  ayapay: 'AYA Pay',
  cbpay: 'CB Pay',
  mmqr: 'MMQR',
  bank: 'Bank Transfer',
  credit: 'Credit (Debt)',
  split: 'Split Payment',
};

export function formatPaymentSummary(
  method: PaymentMethod,
  splitPayments?: SplitPaymentPart[],
): string {
  if (method !== 'split' || !splitPayments || splitPayments.length === 0) {
    return PAYMENT_METHOD_LABELS[method] || method;
  }
  const labels = splitPayments
    .filter((p) => p.amount > 0)
    .map((p) => PAYMENT_METHOD_LABELS[p.method] || p.method);
  return labels.length > 0 ? `Split (${labels.join(' + ')})` : 'Split Payment';
}

export function isQrPaymentMethod(method: PaymentMethod): boolean {
  return ['kbzpay', 'wavepay', 'ayapay', 'cbpay', 'mmqr'].includes(method);
}

export function buildPaymentQrPayload(
  method: PaymentMethod,
  amount: number,
  invoiceNo: string,
  shopName: string,
  accountName?: string,
  accountNo?: string,
): string {
  return [
    `AKT_A_SS_PAY:${method.toUpperCase()}`,
    `MERCHANT:${shopName}`,
    `ACC_NAME:${accountName || shopName}`,
    `ACC_NO:${accountNo || 'UNSET'}`,
    `AMOUNT:${Math.round(amount)}`,
    `CURRENCY:MMK`,
    `REF:${invoiceNo}`,
  ].join('|');
}

export function exportToCsv(filename: string, headers: string[], rows: (string | number | undefined)[][]) {
  const escapeCell = (cell: string | number | undefined) => {
    const str = cell === undefined || cell === null ? '' : String(cell);
    if (/[",\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  const csv = [headers.map(escapeCell).join(','), ...rows.map((r) => r.map(escapeCell).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
