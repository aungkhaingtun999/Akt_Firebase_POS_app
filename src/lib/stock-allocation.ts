import { isValidIsoDateString, sortLotsByMethod } from './expiry';
import { todayIsoDate } from './format';
import type { FifoLot, Product, SaleItem, StockMethod } from '../types/erp';

export interface CheckoutAllocationLine {
  product: Product;
  qty: number;
  unitPrice: number;
  discount: number;
}

export function buildSaleArtifactsFromLotMap(params: {
  cart: CheckoutAllocationLine[];
  lotTracker: Map<string, { lot: FifoLot; remaining: number }>;
  stockMethod: StockMethod;
  warehouseId?: string;
  allowEstimatedCogs?: boolean;
  todayIso?: string;
}) {
  let subtotal = 0;
  let totalCogs = 0;
  const saleItems: SaleItem[] = [];
  const changedLots = new Set<string>();
  const todayIso = params.todayIso ?? todayIsoDate();

  for (const line of params.cart) {
    const qty = Math.floor(Number(line.qty));
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error(`Invalid sale quantity for ${line.product.name}.`);
    }
    const unitPrice = Number(line.unitPrice);
    const discount = Number(line.discount);
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(discount) || discount < 0) {
      throw new Error(`Invalid price or discount for ${line.product.name}.`);
    }
    const lineGross = Math.max(0, unitPrice * qty - discount);
    subtotal += lineGross;

    const candidateLots = Array.from(params.lotTracker.values())
      .filter((entry) => {
        if (entry.lot.productId !== line.product.id || entry.remaining <= 0) return false;
        if (params.warehouseId && entry.lot.warehouseId !== params.warehouseId) return false;
        const expiryDate = entry.lot.expiryDate?.trim();
        if (expiryDate) {
          if (!isValidIsoDateString(expiryDate)) {
            throw new Error(`FIFO lot ${entry.lot.id} has an invalid expiry date. Checkout was blocked for correction.`);
          }
          if (expiryDate < todayIso) return false;
        }
        return true;
      })
      .map((entry) => entry.lot);
    const orderedLots = sortLotsByMethod(candidateLots, params.stockMethod);

    let need = qty;
    let lineCogs = 0;
    for (const ordered of orderedLots) {
      if (need <= 0) break;
      const entry = params.lotTracker.get(ordered.id);
      if (!entry || entry.remaining <= 0) continue;
      const take = Math.min(entry.remaining, need);
      lineCogs += take * entry.lot.unitCost;
      entry.remaining -= take;
      need -= take;
      changedLots.add(entry.lot.id);
    }
    if (need > 0) {
      if (!params.allowEstimatedCogs) {
        throw new Error(
          `Insufficient unexpired stock in the selected warehouse for ${line.product.name}. Short by ${need}.`,
        );
      }
      lineCogs += need * Math.max(0, Number(line.product.lastCost) || 0);
    }

    const unitCogs = Math.round((lineCogs / qty) * 100) / 100;
    totalCogs += lineCogs;

    saleItems.push({
      productId: line.product.id,
      sku: line.product.sku,
      name: line.product.name,
      qty,
      unitPrice,
      discount,
      lineTotal: lineGross,
      unitCogs,
      lineCogs: Math.round(lineCogs),
    });
  }

  return { subtotal, totalCogs, saleItems, changedLots };
}
