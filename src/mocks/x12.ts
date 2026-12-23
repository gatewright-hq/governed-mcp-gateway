/**
 * Just enough X12 to make the EDI demo honest: split segments and elements,
 * summarise an 850 (purchase order) or 810 (invoice), and build a 997
 * (functional acknowledgement) for one of them.
 */
export interface Segment {
  tag: string;
  elements: string[];
}

export function parseX12(raw: string): Segment[] {
  return raw
    .split('~')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [tag, ...elements] = s.split('*');
      return { tag, elements };
    });
}

function el(segments: Segment[], tag: string, index: number): string | undefined {
  return segments.find((s) => s.tag === tag)?.elements[index - 1];
}

export function summarise(raw: string): Record<string, unknown> {
  const segs = parseX12(raw);
  const type = el(segs, 'ST', 1);
  const base = {
    transactionSet: type,
    sender: el(segs, 'ISA', 6)?.trim(),
    receiver: el(segs, 'ISA', 8)?.trim(),
    groupControlNumber: el(segs, 'GS', 6),
    segmentCount: segs.length,
  };
  if (type === '850') {
    const lines = segs.filter((s) => s.tag === 'PO1').map((s) => ({ line: s.elements[0], qty: Number(s.elements[1]), unit: s.elements[2], unitPrice: Number(s.elements[3]), sku: s.elements[6] }));
    return { ...base, purchaseOrderNumber: el(segs, 'BEG', 3), orderDate: el(segs, 'BEG', 5), lines, lineCount: lines.length };
  }
  if (type === '810') {
    return {
      ...base,
      invoiceNumber: el(segs, 'BIG', 2),
      invoiceDate: el(segs, 'BIG', 1),
      purchaseOrderNumber: el(segs, 'BIG', 4),
      totalAmount: Number(el(segs, 'TDS', 1) ?? 0) / 100,
      lineCount: segs.filter((s) => s.tag === 'IT1').length,
    };
  }
  return base;
}

/** Build a 997 acknowledging the group in `raw`. status 'A' = accepted, 'R' = rejected. */
export function build997(raw: string, status: 'A' | 'R', controlNumber: number, now = new Date()): string {
  const segs = parseX12(raw);
  const isa = segs.find((s) => s.tag === 'ISA')!.elements;
  const gs = segs.find((s) => s.tag === 'GS')!.elements;
  const st = segs.find((s) => s.tag === 'ST')!.elements;
  const date = now.toISOString().slice(2, 10).replace(/-/g, '');
  const longDate = now.toISOString().slice(0, 10).replace(/-/g, '');
  const time = now.toISOString().slice(11, 16).replace(':', '');
  const ctl = String(controlNumber).padStart(9, '0');
  const funcId = gs[0]; // PO or IN
  return [
    // Envelope goes back the other way: we (the original receiver, ISA07/08) send to the partner (ISA05/06).
    `ISA*00*          *00*          *${isa[6]}*${isa[7]}*${isa[4]}*${isa[5]}*${date}*${time}*U*00401*${ctl}*0*P*>`,
    `GS*FA*${isa[7].trim()}*${isa[5].trim()}*${longDate}*${time}*${controlNumber}*X*004010`,
    `ST*997*0001`,
    `AK1*${funcId}*${gs[5]}`,
    `AK2*${st[0]}*${st[1]}`,
    `AK5*${status}`,
    `AK9*${status}*1*1*${status === 'A' ? 1 : 0}`,
    `SE*6*0001`,
    `GE*1*${controlNumber}`,
    `IEA*1*${ctl}`,
  ].join('~') + '~';
}
