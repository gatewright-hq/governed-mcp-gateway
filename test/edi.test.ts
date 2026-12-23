import { describe, expect, it } from 'vitest';
import po77810 from '../fixtures/edi/850-northwind-po77810.x12';
import po55021 from '../fixtures/edi/850-contoso-po55021.x12';
import asn from '../fixtures/edi/856-northwind-asn.x12';
import inv from '../fixtures/edi/810-northwind-inv90331.x12';
import { build997, detectSeparators, parseInterchange, summarise } from '../src/mocks/x12.js';
import { matchInvoice } from '../src/mocks/reconcile.js';
import { ALL_SCOPES, callJson, connect, makeGateway, principal } from './helpers.js';

describe('X12 parser', () => {
  it('detects separators from the ISA segment', () => {
    expect(detectSeparators(po77810)).toEqual({ element: '*', subElement: '>', segment: '~' });
    expect(detectSeparators(po55021)).toEqual({ element: ':', subElement: '+', segment: "'" });
    expect(() => detectSeparators('GS*PO~')).toThrow(/ISA/);
  });

  it('parses envelopes with either separator set', () => {
    const a = parseInterchange(po77810);
    expect(a).toMatchObject({ sender: 'NORTHWIND', receiver: 'GATEWAYDEMO', controlNumber: '000000101', segmentCount: 18 });
    expect(a.groups[0]).toMatchObject({ functionalId: 'PO', controlNumber: '101' });
    expect(a.groups[0].transactions[0]).toMatchObject({ type: '850', controlNumber: '0001' });
    expect(a.groups[0].transactions[0].segments.map((s) => s.tag)).toEqual(['BEG', 'REF', 'DTM', 'N1', 'N1', 'N3', 'N4', 'PO1', 'PID', 'PO1', 'PID', 'CTT']);

    const b = parseInterchange(po55021);
    expect(b).toMatchObject({ sender: 'CONTOSO', separators: { element: ':', segment: "'" } });
    expect(summarise(b.groups[0].transactions[0])).toMatchObject({ purchaseOrderNumber: 'PO-55021', lineCount: 1, lines: [{ sku: 'BRACKET-L', qty: 70, unitPrice: 8 }] });
  });

  it('summarises 850, 810 and 856', () => {
    const tx = (raw: string) => parseInterchange(raw).groups[0].transactions[0];
    expect(summarise(tx(po77810))).toMatchObject({ transactionSet: '850', purchaseOrderNumber: 'PO-77810', orderDate: '20261218', shipTo: 'Northwind DC 3', lineCount: 2, total: 1840 });
    expect(summarise(tx(inv))).toMatchObject({ transactionSet: '810', invoiceNumber: 'INV-90331', purchaseOrderNumber: 'PO-77810', totalAmount: 1840, lines: [{ sku: 'WIDGET-A', qty: 40, unitPrice: 32.5 }, { sku: 'GASKET-9', qty: 180, unitPrice: 3 }] });
    expect(summarise(tx(asn))).toMatchObject({ transactionSet: '856', shipmentId: 'SHIP-55012', carrier: 'UPSN', billOfLading: 'BOL-887213', orders: [{ purchaseOrderNumber: 'PO-77810', items: [{ sku: 'WIDGET-A', qty: 40 }, { sku: 'GASKET-9', qty: 180 }] }] });
  });

  it('builds a 997 back to the sender with the same separators, and parses its own output', () => {
    const raw = build997(parseInterchange(po55021), 'A', 42, new Date('2026-12-24T10:15:00Z'));
    expect(raw.startsWith('ISA:00:')).toBe(true);
    const ack = parseInterchange(raw);
    expect(ack).toMatchObject({ sender: 'GATEWAYDEMO', receiver: 'CONTOSO', controlNumber: '000000042', separators: { element: ':', subElement: '+', segment: "'" } });
    expect(ack.groups[0]).toMatchObject({ functionalId: 'FA', sender: 'GATEWAYDEMO', receiver: 'CONTOSO', controlNumber: '42' });
    expect(summarise(ack.groups[0].transactions[0])).toMatchObject({ transactionSet: '997', acknowledgedFunctionalId: 'PO', acknowledgedGroupControlNumber: '102', acknowledgedTransactionSets: [{ type: '850', controlNumber: '0001' }], status: 'A', received: 1, accepted: 1 });
    const se = ack.groups[0].transactions[0].segments.length + 2; // ST and SE
    expect(raw).toContain(`SE:${se}:0001'`);
  });
});

describe('invoice matching', () => {
  it('finds quantity and price exceptions and explains short shipments', () => {
    const tx = (raw: string) => summarise(parseInterchange(raw).groups[0].transactions[0]) as any;
    const result = matchInvoice(tx(inv), tx(po77810), tx(asn));
    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([
      expect.objectContaining({ sku: 'WIDGET-A', field: 'unitPrice', invoice: 32.5, purchaseOrder: 31 }),
      expect.objectContaining({ sku: 'GASKET-9', field: 'qty', invoice: 180, purchaseOrder: 200, shipped: 180, note: expect.stringContaining('short shipment') }),
    ]);
    expect(matchInvoice(tx(inv), undefined, undefined).mismatches[0].note).toMatch(/no 850/);
  });
});

describe('EDI adapter end to end', () => {
  it('reads the feed, finds mismatches, then drafts and sends a 997 through two approvals', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(ALL_SCOPES));

    const all = await callJson(client, 'edi_list_transactions');
    expect(all.json.map((t: any) => `${t.id}:${t.status}`)).toEqual(['TX-850-101:received', 'TX-856-103:acknowledged', 'TX-850-102:received', 'TX-810-104:received']);
    expect(all.json[0].raw).toBeUndefined();

    const pos = await callJson(client, 'edi_list_purchase_orders', { partner: 'CONTOSO' });
    expect(pos.json).toEqual([expect.objectContaining({ transactionId: 'TX-850-102', purchaseOrderNumber: 'PO-55021' })]);
    expect((await callJson(client, 'edi_list_ship_notices')).json[0]).toMatchObject({ shipmentId: 'SHIP-55012' });
    expect((await callJson(client, 'edi_list_invoices')).json[0]).toMatchObject({ invoiceNumber: 'INV-90331' });

    const one = await callJson(client, 'edi_get_transaction', { transactionId: 'TX-850-102' });
    expect(one.json.interchange).toMatchObject({ sender: 'CONTOSO', separators: { element: ':' } });
    expect(one.json.parsed[0].purchaseOrderNumber).toBe('PO-55021');

    const mismatches = await callJson(client, 'edi_find_invoice_mismatches', { invoiceNumber: 'INV-90331' });
    expect(mismatches.json).toMatchObject({ ok: false, purchaseOrderNumber: 'PO-77810', shipNoticeId: 'SHIP-55012' });
    expect(mismatches.json.mismatches).toHaveLength(2);

    const acks = await callJson(client, 'edi_list_acknowledgements');
    expect(acks.json).toEqual([expect.objectContaining({ id: 'ACK-997-5000', status: 'sent', forTransactionId: 'TX-856-103' })]);

    // Write 1: draft. Nothing changes until approved.
    const draft = await callJson(client, 'edi_draft_997', { body: { transactionId: 'TX-850-101', status: 'A', note: 'PO looks fine' } });
    expect(draft.json.status).toBe('pending_approval');
    expect(draft.json.preview).toMatchObject({ kind: 'create', proposed: { transactionId: 'TX-850-101' } });
    expect((await callJson(client, 'edi_list_acknowledgements', { status: 'draft' })).json).toEqual([]);
    const drafted = await gateway.approve(draft.json.approvalId, 'edi-ops');
    expect(drafted.item.status).toBe('executed');
    const ackId = (drafted.item.result!.body as any).id;
    expect(ackId).toBe('ACK-997-5001');
    expect((await callJson(client, 'edi_get_transaction', { transactionId: 'TX-850-101' })).json.status).toBe('received');

    // Write 2: send. The preview shows the draft 997 that would go out.
    const send = await callJson(client, 'edi_send_997', { acknowledgementId: ackId });
    expect(send.json.preview.kind).toBe('action');
    expect(send.json.preview.current).toMatchObject({ id: ackId, status: 'draft', parsed: { acknowledgedGroupControlNumber: '101' } });
    const sent = await gateway.approve(send.json.approvalId, 'edi-ops');
    expect(sent.item.result!.body).toMatchObject({ status: 'sent', deliveredTo: expect.stringContaining('NORTHWIND') });
    expect((await callJson(client, 'edi_get_transaction', { transactionId: 'TX-850-101' })).json.status).toBe('acknowledged');

    const raw = (await callJson(client, 'edi_get_acknowledgement', { acknowledgementId: ackId })).json.raw as string;
    const ix = parseInterchange(raw);
    expect([ix.sender, ix.receiver]).toEqual(['GATEWAYDEMO', 'NORTHWIND']);

    // Sending twice fails upstream and is recorded as failed.
    const again = await callJson(client, 'edi_send_997', { acknowledgementId: ackId });
    const second = await gateway.approve(again.json.approvalId, 'edi-ops');
    expect(second.item.status).toBe('failed');
    expect(second.item.result?.status).toBe(409);

    const events = (await gateway.audit.entries()).map((e) => e.event);
    expect(events.filter((e) => e === 'execute')).toHaveLength(3);
    expect(events.filter((e) => e === 'approve')).toHaveLength(3);
  });

  it('read-only agents can draft nothing and send nothing', async () => {
    const client = await connect(makeGateway(), principal(['edi:read']));
    const draft = await callJson(client, 'edi_draft_997', { body: { transactionId: 'TX-850-102' } });
    expect(draft.isError).toBe(true);
    expect(draft.text).toContain('edi:draft');
    const send = await callJson(client, 'edi_send_997', { acknowledgementId: 'ACK-997-5000' });
    expect(send.isError).toBe(true);
    expect(send.text).toContain('edi:send');
  });

  it('a drafting agent without edi:send cannot send', async () => {
    const client = await connect(makeGateway(), principal(['edi:read', 'edi:draft']));
    const draft = await callJson(client, 'edi_draft_997', { body: { transactionId: 'TX-850-102' } });
    expect(draft.isError).toBe(false);
    expect((await callJson(client, 'edi_send_997', { acknowledgementId: 'x' })).text).toContain('403');
  });
});
