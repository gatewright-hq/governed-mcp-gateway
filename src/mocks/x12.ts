/**
 * A small hand-written X12 parser. Enough to read real interchanges honestly:
 * ISA/GS/ST envelopes, separators detected from the ISA segment (or given
 * explicitly), and summaries for the transaction sets the demo cares about:
 * 850 purchase order, 810 invoice, 856 ship notice, 997 acknowledgement.
 * No external library.
 */
export interface Separators {
  element: string; // ISA position 3, usually "*"
  subElement: string; // ISA16, usually ">" or ":"
  segment: string; // the character after ISA16, usually "~"
}

export interface Segment {
  tag: string;
  elements: string[];
}

export interface TransactionSet {
  /** ST01, e.g. "850" */
  type: string;
  /** ST02 control number */
  controlNumber: string;
  segments: Segment[];
}

export interface FunctionalGroup {
  functionalId: string; // GS01: PO, IN, SH, FA
  sender: string; // GS02
  receiver: string; // GS03
  date: string; // GS04
  controlNumber: string; // GS06
  transactions: TransactionSet[];
}

export interface Interchange {
  separators: Separators;
  senderQualifier: string; // ISA05
  sender: string; // ISA06 trimmed
  receiverQualifier: string; // ISA07
  receiver: string; // ISA08 trimmed
  date: string; // ISA09
  time: string; // ISA10
  controlNumber: string; // ISA13
  groups: FunctionalGroup[];
  segmentCount: number;
}

export const DEFAULT_SEPARATORS: Separators = { element: '*', subElement: '>', segment: '~' };

/** The ISA segment is fixed width: 106 characters including the segment terminator. */
export function detectSeparators(raw: string): Separators {
  const text = raw.trimStart();
  if (!text.startsWith('ISA') || text.length < 106) throw new Error('Not an X12 interchange: missing ISA segment');
  return { element: text[3], subElement: text[104], segment: text[105] };
}

export function parseSegments(raw: string, separators: Separators): Segment[] {
  return raw
    .split(separators.segment)
    .map((s) => s.replace(/^[\r\n\s]+/, ''))
    .filter((s) => s.length > 0)
    .map((s) => {
      const [tag, ...elements] = s.split(separators.element);
      return { tag, elements };
    });
}

export function parseInterchange(raw: string, separators?: Separators): Interchange {
  const sep = separators ?? detectSeparators(raw);
  const segments = parseSegments(raw, sep);
  const isa = segments[0];
  if (!isa || isa.tag !== 'ISA') throw new Error('Not an X12 interchange: first segment must be ISA');

  const groups: FunctionalGroup[] = [];
  let group: FunctionalGroup | null = null;
  let tx: TransactionSet | null = null;
  for (const seg of segments) {
    switch (seg.tag) {
      case 'GS':
        group = { functionalId: seg.elements[0], sender: seg.elements[1], receiver: seg.elements[2], date: seg.elements[3], controlNumber: seg.elements[5], transactions: [] };
        groups.push(group);
        break;
      case 'ST':
        if (!group) throw new Error('ST outside of a GS group');
        tx = { type: seg.elements[0], controlNumber: seg.elements[1], segments: [] };
        group.transactions.push(tx);
        break;
      case 'SE':
        tx = null;
        break;
      case 'GE':
        group = null;
        break;
      case 'ISA':
      case 'IEA':
        break;
      default:
        if (tx) tx.segments.push(seg);
    }
  }
  return {
    separators: sep,
    senderQualifier: isa.elements[4],
    sender: isa.elements[5].trim(),
    receiverQualifier: isa.elements[6],
    receiver: isa.elements[7].trim(),
    date: isa.elements[8],
    time: isa.elements[9],
    controlNumber: isa.elements[12],
    groups,
    segmentCount: segments.length,
  };
}

const el = (segments: Segment[], tag: string, index: number) => segments.find((s) => s.tag === tag)?.elements[index - 1];
const all = (segments: Segment[], tag: string) => segments.filter((s) => s.tag === tag);

/** Product id from a PO1 / IT1 / LIN pair list (qualifier, value): prefers VP (vendor part), then anything. */
function productId(pairs: string[]): string | undefined {
  for (let i = 0; i + 1 < pairs.length; i += 2) if (pairs[i] === 'VP') return pairs[i + 1];
  for (let i = 0; i + 1 < pairs.length; i += 2) if (pairs[i]) return pairs[i + 1];
  return undefined;
}

export interface LineItem {
  line: string;
  sku?: string;
  qty: number;
  unit: string;
  unitPrice?: number;
}

export function summarise(tx: TransactionSet): Record<string, unknown> {
  const s = tx.segments;
  const base = { transactionSet: tx.type, controlNumber: tx.controlNumber, segmentCount: s.length };
  switch (tx.type) {
    case '850': {
      const lines: LineItem[] = all(s, 'PO1').map((p) => ({ line: p.elements[0], qty: Number(p.elements[1]), unit: p.elements[2], unitPrice: Number(p.elements[3]), sku: productId(p.elements.slice(5)) }));
      const shipTo = all(s, 'N1').find((n) => n.elements[0] === 'ST')?.elements[1];
      return { ...base, purchaseOrderNumber: el(s, 'BEG', 3), orderDate: el(s, 'BEG', 5), shipTo, lines, lineCount: lines.length, total: lines.reduce((t, l) => t + l.qty * (l.unitPrice ?? 0), 0) };
    }
    case '810': {
      const lines: LineItem[] = all(s, 'IT1').map((p) => ({ line: p.elements[0], qty: Number(p.elements[1]), unit: p.elements[2], unitPrice: Number(p.elements[3]), sku: productId(p.elements.slice(5)) }));
      return { ...base, invoiceNumber: el(s, 'BIG', 2), invoiceDate: el(s, 'BIG', 1), purchaseOrderNumber: el(s, 'BIG', 4), lines, lineCount: lines.length, totalAmount: Number(el(s, 'TDS', 1) ?? 0) / 100 };
    }
    case '856': {
      // HL loops: S (shipment) > O (order) > I (item). We walk segments in order and attach LIN/SN1 to the current order.
      const orders: Array<{ purchaseOrderNumber?: string; items: Array<{ sku?: string; qty: number; unit: string }> }> = [];
      let current: (typeof orders)[number] | null = null;
      let pendingLin: string | undefined;
      for (const seg of s) {
        if (seg.tag === 'HL' && seg.elements[2] === 'O') orders.push((current = { items: [] }));
        else if (seg.tag === 'PRF' && current) current.purchaseOrderNumber = seg.elements[0];
        else if (seg.tag === 'LIN') pendingLin = productId(seg.elements.slice(1));
        else if (seg.tag === 'SN1' && current) current.items.push({ sku: pendingLin, qty: Number(seg.elements[1]), unit: seg.elements[2] });
      }
      return { ...base, shipmentId: el(s, 'BSN', 2), shipDate: el(s, 'BSN', 3), carrier: all(s, 'TD5')[0]?.elements[2], billOfLading: all(s, 'REF').find((r) => r.elements[0] === 'BM')?.elements[1], orders, itemCount: orders.reduce((n, o) => n + o.items.length, 0) };
    }
    case '997': {
      const ak9 = all(s, 'AK9')[0]?.elements ?? [];
      return { ...base, acknowledgedFunctionalId: el(s, 'AK1', 1), acknowledgedGroupControlNumber: el(s, 'AK1', 2), acknowledgedTransactionSets: all(s, 'AK2').map((a) => ({ type: a.elements[0], controlNumber: a.elements[1] })), status: ak9[0], received: Number(ak9[2] ?? 0), accepted: Number(ak9[3] ?? 0) };
    }
    default:
      return base;
  }
}

const ACK_STATUS = { A: 'accepted', R: 'rejected', E: 'accepted with errors' } as const;
export type AckStatus = keyof typeof ACK_STATUS;
export const describeAckStatus = (status: AckStatus) => ACK_STATUS[status];

/**
 * Build a 997 acknowledging every transaction set in the first functional
 * group of `interchange`, going back to the sender, with the same separators.
 */
export function build997(interchange: Interchange, status: AckStatus, controlNumber: number, now = new Date()): string {
  const group = interchange.groups[0];
  if (!group) throw new Error('Interchange has no functional group to acknowledge');
  const { element: e, subElement: sub, segment: term } = interchange.separators;
  const iso = now.toISOString();
  const date6 = iso.slice(2, 10).replace(/-/g, '');
  const date8 = iso.slice(0, 10).replace(/-/g, '');
  const time = iso.slice(11, 16).replace(':', '');
  const ctl9 = String(controlNumber).padStart(9, '0');
  const pad = (v: string, n: number) => v.padEnd(n).slice(0, n);
  const accepted = status === 'R' ? 0 : group.transactions.length;

  const body: string[][] = [
    ['ST', '997', '0001'],
    ['AK1', group.functionalId, group.controlNumber],
    ...group.transactions.flatMap((tx) => [
      ['AK2', tx.type, tx.controlNumber],
      ['AK5', status],
    ]),
    ['AK9', status, String(group.transactions.length), String(group.transactions.length), String(accepted)],
  ];
  body.push(['SE', String(body.length + 1), '0001']);

  const segments: string[][] = [
    ['ISA', '00', pad('', 10), '00', pad('', 10), interchange.receiverQualifier, pad(interchange.receiver, 15), interchange.senderQualifier, pad(interchange.sender, 15), date6, time, 'U', '00401', ctl9, '0', 'P', sub],
    ['GS', 'FA', interchange.receiver, interchange.sender, date8, time, String(controlNumber), 'X', '004010'],
    ...body,
    ['GE', '1', String(controlNumber)],
    ['IEA', '1', ctl9],
  ];
  return segments.map((seg) => seg.join(e) + term).join('');
}
