/**
 * Three-way match of an 810 invoice against its 850 purchase order and, when
 * one exists, the 856 ship notice. The "exception" tool for the EDI demo.
 */
import type { LineItem } from './x12.js';

export interface Mismatch {
  sku: string;
  field: 'qty' | 'unitPrice' | 'line';
  invoice?: number | string;
  purchaseOrder?: number | string;
  shipped?: number;
  note: string;
}

export interface MatchResult {
  invoiceNumber: string;
  purchaseOrderNumber?: string;
  shipNoticeId?: string;
  ok: boolean;
  mismatches: Mismatch[];
}

interface InvoiceSummary { invoiceNumber: string; purchaseOrderNumber?: string; lines: LineItem[] }
interface PoSummary { purchaseOrderNumber: string; lines: LineItem[] }
interface AsnSummary { shipmentId: string; orders: Array<{ purchaseOrderNumber?: string; items: Array<{ sku?: string; qty: number }> }> }

export function matchInvoice(invoice: InvoiceSummary, po: PoSummary | undefined, asn: AsnSummary | undefined): MatchResult {
  const mismatches: Mismatch[] = [];
  if (!po) {
    return { invoiceNumber: invoice.invoiceNumber, purchaseOrderNumber: invoice.purchaseOrderNumber, ok: false, mismatches: [{ sku: '*', field: 'line', note: `no 850 found for ${invoice.purchaseOrderNumber ?? 'unknown PO'}` }] };
  }
  const shipped = new Map<string, number>();
  for (const order of asn?.orders ?? []) {
    if (order.purchaseOrderNumber && order.purchaseOrderNumber !== po.purchaseOrderNumber) continue;
    for (const item of order.items) if (item.sku) shipped.set(item.sku, (shipped.get(item.sku) ?? 0) + item.qty);
  }
  const poBySku = new Map(po.lines.map((l) => [l.sku ?? '', l]));

  for (const line of invoice.lines) {
    const sku = line.sku ?? `line ${line.line}`;
    const ordered = poBySku.get(line.sku ?? '');
    if (!ordered) {
      mismatches.push({ sku, field: 'line', invoice: line.qty, note: 'invoiced item is not on the purchase order' });
      continue;
    }
    if (line.qty !== ordered.qty) {
      const s = shipped.get(sku);
      mismatches.push({ sku, field: 'qty', invoice: line.qty, purchaseOrder: ordered.qty, shipped: s, note: s !== undefined && s === line.qty ? 'invoice matches the ship notice, not the order (short shipment)' : 'invoiced quantity differs from ordered quantity' });
    }
    if (line.unitPrice !== undefined && ordered.unitPrice !== undefined && line.unitPrice !== ordered.unitPrice) {
      mismatches.push({ sku, field: 'unitPrice', invoice: line.unitPrice, purchaseOrder: ordered.unitPrice, note: 'invoiced unit price differs from the agreed price' });
    }
  }
  for (const line of po.lines) {
    if (line.sku && !invoice.lines.some((l) => l.sku === line.sku)) mismatches.push({ sku: line.sku, field: 'line', purchaseOrder: line.qty, shipped: shipped.get(line.sku), note: 'ordered item is missing from the invoice' });
  }
  return { invoiceNumber: invoice.invoiceNumber, purchaseOrderNumber: po.purchaseOrderNumber, shipNoticeId: asn?.shipmentId, ok: mismatches.length === 0, mismatches };
}
