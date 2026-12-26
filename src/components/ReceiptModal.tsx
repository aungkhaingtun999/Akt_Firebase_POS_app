import { Printer, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import {
  PAYMENT_METHOD_LABELS,
  buildPaymentQrPayload,
  formatMoney,
  formatTimestamp,
  isQrPaymentMethod,
} from '../lib/format';
import {
  computeSaleLineDiscountTotal,
  formatOrderDiscountLabel,
  formatTaxDisplayLabel,
  inferSaleTaxRate,
  inferSaleTaxableAmount,
} from '../lib/discount-tax';
import type { Sale, StoreSettings } from '../types/erp';

interface ReceiptModalProps {
  sale: Sale;
  store: StoreSettings;
  onClose: () => void;
}

export function ReceiptModal({ sale, store, onClose }: ReceiptModalProps) {
  const payAccount = store.paymentAccounts?.[sale.paymentMethod];
  const qrValue = isQrPaymentMethod(sale.paymentMethod)
    ? buildPaymentQrPayload(
        sale.paymentMethod,
        sale.total,
        sale.invoiceNo,
        store.name,
        payAccount?.accountName,
        payAccount?.accountNo,
      )
    : `AKT_A_SS_INV:${sale.invoiceNo}|TOTAL:${sale.total}|DATE:${sale.saleDate}`;

  const lineDiscTotal = computeSaleLineDiscountTotal(sale, store.currency);
  const effectiveRate = inferSaleTaxRate(sale);
  const taxableAmt = inferSaleTaxableAmount(sale, store.currency);
  const taxMode = sale.taxMode || store.taxMode || 'exclusive';
  const taxLabelText = formatTaxDisplayLabel({
    taxLabel: sale.taxLabel || store.taxLabel,
    taxRate: effectiveRate,
    taxMode,
    taxExempt: sale.taxExempt,
  });
  const orderDiscLabel = formatOrderDiscountLabel({
    discountType: sale.discountType,
    discountValue: sale.discountValue,
    discountReason: sale.discountReason,
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md max-h-[92vh] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Receipt Preview</h3>
          <div className="flex items-center gap-2">
            <button
              onClick={() => window.print()}
              title="Print Receipt (F10)"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print 80mm</span>
              <kbd className="hidden sm:inline ml-0.5 px-1 py-0.2 text-[9px] font-mono bg-white/15 border border-white/25 rounded">
                F10
              </kbd>
            </button>
            <button
              onClick={onClose}
              aria-label="Close receipt"
              title="Close (Esc)"
              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="overflow-y-auto p-6 bg-slate-50 flex justify-center">
          <div
            id="nexora-print-receipt"
            className="w-[300px] bg-white border border-slate-200 p-5 text-slate-900 font-mono text-[11px] leading-relaxed"
          >
            <div className="text-center pb-3 border-b border-dashed border-slate-300 space-y-0.5">
              <div className="text-base font-bold font-[var(--font-display)] tracking-tight">
                {store.name}
              </div>
              {store.nameMm && <div className="text-xs font-sans">{store.nameMm}</div>}
              {store.address && <div className="text-[10px] text-slate-600">{store.address}</div>}
              {store.phone && <div className="text-[10px] text-slate-600">Tel: {store.phone}</div>}
              {store.taxRegistrationNo && <div className="text-[10px] text-slate-600">TIN: {store.taxRegistrationNo}</div>}
            </div>

            <div className="py-2.5 border-b border-dashed border-slate-300 space-y-0.5 text-[10px]">
              {sale.syncStatus === 'queued_offline' && (
                <div className="mb-2 border-2 border-amber-500 bg-amber-50 px-2 py-2 text-center font-sans text-[10px] font-bold uppercase tracking-wide text-amber-900">
                  Offline — Pending Server Sync
                  <div className="mt-1 normal-case font-normal tracking-normal">
                    Saved on this device. Not yet confirmed by the server.
                  </div>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-500">Invoice</span>
                <span className="font-semibold">{sale.invoiceNo}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Date</span>
                <span>{formatTimestamp(sale.createdAt)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Customer</span>
                <span>{sale.customerName || 'Walk-in'}</span>
              </div>
              {(sale.cashierName || sale.cashierEmail) && (
                <div className="flex justify-between">
                  <span className="text-slate-500">Cashier</span>
                  <span>{sale.cashierName || sale.cashierEmail}</span>
                </div>
              )}
              <div className="flex justify-between items-center pt-0.5">
                <span className="text-slate-500">Sale Type</span>
                <span
                  className={`px-1.5 py-0.5 text-[9px] font-bold tracking-wider uppercase rounded border ${
                    (sale.saleType || sale.pricingTier) === 'wholesale'
                      ? 'bg-amber-100 text-amber-900 border-amber-400'
                      : 'bg-slate-100 text-slate-800 border-slate-300'
                  }`}
                >
                  {(sale.saleType || sale.pricingTier).toUpperCase()}
                  {sale.manualModeOverride ? ' · OVR' : ''}
                </span>
              </div>
            </div>

            <div className="py-2.5 border-b border-dashed border-slate-300 space-y-2">
              {sale.items.map((item, idx) => (
                <div key={`${item.productId}-${idx}`} className="space-y-0.5">
                  <div className="font-medium font-sans text-[11px] text-slate-900">
                    {item.name}
                  </div>
                  <div className="flex justify-between tabular-nums text-[10px] text-slate-600">
                    <span>
                      {item.qty} x {formatMoney(item.unitPrice, store.currency)}
                      {item.discount > 0 ? ` (-${formatMoney(item.discount, store.currency)})` : ''}
                    </span>
                    <span className="text-slate-900 font-medium">
                      {formatMoney(item.lineTotal, store.currency)}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1 tabular-nums">
              {lineDiscTotal > 0 && (
                <div className="flex justify-between text-[10px] text-slate-500">
                  <span>Item Discounts</span>
                  <span>-{formatMoney(lineDiscTotal, store.currency)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-600">Subtotal</span>
                <span>{formatMoney(sale.subtotal, store.currency)}</span>
              </div>
              {sale.discountAmount > 0 && (
                <div className="flex justify-between gap-2">
                  <span className="text-slate-600 font-sans text-[10px]">{orderDiscLabel}</span>
                  <span className="shrink-0">-{formatMoney(sale.discountAmount, store.currency)}</span>
                </div>
              )}
              {(sale.taxAmount > 0 || sale.taxExempt) && (
                <div className="flex justify-between text-[10px] text-slate-500">
                  <span>Taxable Amount</span>
                  <span>{formatMoney(taxableAmt, store.currency)}</span>
                </div>
              )}
              {(sale.taxAmount > 0 || sale.taxExempt || effectiveRate > 0) && (
                <div className="space-y-0.5">
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-600 font-sans text-[10px]">{taxLabelText}</span>
                    <span className="shrink-0">{formatMoney(sale.taxAmount, store.currency)}</span>
                  </div>
                  {sale.taxExempt && sale.taxExemptReason && (
                    <div className="text-[9px] text-amber-700 font-sans pl-1">Reason: {sale.taxExemptReason}</div>
                  )}
                </div>
              )}
              <div className="flex justify-between text-xs font-bold pt-1 border-t border-slate-200">
                <span>TOTAL</span>
                <span>{formatMoney(sale.total, store.currency)}</span>
              </div>
              {sale.paymentMethod === 'split' && sale.splitPayments && sale.splitPayments.length > 0 ? (
                <div className="pt-1 space-y-0.5 text-[10px]">
                  <div className="text-slate-500 font-semibold">Split Payment:</div>
                  {sale.splitPayments.map((part, idx) => (
                    <div key={`${part.method}-${idx}`} className="flex justify-between pl-2">
                      <span className="text-slate-600">
                        {PAYMENT_METHOD_LABELS[part.method] || part.method}
                        {part.ref ? ` (${part.ref})` : ''}
                      </span>
                      <span>{formatMoney(part.amount, store.currency)}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="flex justify-between text-[10px] pt-1">
                  <span className="text-slate-600">
                    Paid ({PAYMENT_METHOD_LABELS[sale.paymentMethod]})
                  </span>
                  <span>{formatMoney(sale.cashReceived ?? sale.total, store.currency)}</span>
                </div>
              )}
              {(sale.changeGiven ?? 0) > 0 && (
                <div className="flex justify-between text-[10px]">
                  <span className="text-slate-600">Change</span>
                  <span>{formatMoney(sale.changeGiven ?? 0, store.currency)}</span>
                </div>
              )}
              {sale.paymentRef && (
                <div className="flex justify-between text-[10px]">
                  <span className="text-slate-600">Ref</span>
                  <span>{sale.paymentRef}</span>
                </div>
              )}
            </div>

            <div className="pt-3 flex flex-col items-center gap-2 text-center">
              <QRCodeSVG value={qrValue} size={88} level="M" />
              <div className="text-[10px] text-slate-600 font-sans">
                {store.receiptFooter || 'Thank you for your business!'}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
