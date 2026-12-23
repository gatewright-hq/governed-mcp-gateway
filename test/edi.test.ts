import { describe, expect, it } from 'vitest';
import { parseX12, summarise } from '../src/mocks/x12.js';
import { ALL_SCOPES, callJson, connect, makeGateway, principal } from './helpers.js';

describe('EDI adapter end to end', () => {
  it('reads 850s and 810s, acknowledges one through approval, and the 997 appears', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(ALL_SCOPES));

    const pos = await callJson(client, 'edi_listTransactions', { type: '850' });
    expect(pos.json.map((t: any) => t.id)).toEqual(['TX-850-101', 'TX-850-102']);
    expect(pos.json[0].raw).toBeUndefined();

    const po = await callJson(client, 'edi_getTransaction', { transactionId: 'TX-850-101' });
    expect(po.json.parsed).toMatchObject({ transactionSet: '850', purchaseOrderNumber: 'PO-77810', lineCount: 2, sender: 'NORTHWIND' });
    expect(po.json.parsed.lines[0]).toMatchObject({ sku: 'WIDGET-A', qty: 40 });

    const inv = await callJson(client, 'edi_getTransaction', { transactionId: 'TX-810-201' });
    expect(inv.json.parsed).toMatchObject({ transactionSet: '810', invoiceNumber: 'INV-90331', totalAmount: 2300 });

    const proposed = await callJson(client, 'edi_acknowledgeTransaction', { transactionId: 'TX-850-101', body: { status: 'A' } });
    expect(proposed.json.status).toBe('pending_approval');
    expect(proposed.json.preview.kind).toBe('action');
    expect((await callJson(client, 'edi_listAcknowledgements')).json).toEqual([]);

    const { item } = await gateway.approve(proposed.json.approvalId, 'edi-ops');
    expect(item.status).toBe('executed');
    expect(item.result?.status).toBe(201);

    const acks = await callJson(client, 'edi_listAcknowledgements');
    expect(acks.json).toHaveLength(1);
    const segs = parseX12(acks.json[0].raw);
    expect(segs.find((s) => s.tag === 'ST')?.elements[0]).toBe('997');
    expect(segs.find((s) => s.tag === 'AK1')?.elements).toEqual(['PO', '101']);
    const isa = segs.find((s) => s.tag === 'ISA')!.elements;
    expect([isa[5].trim(), isa[7].trim()]).toEqual(['GATEWAYDEMO', 'NORTHWIND']); // from us, back to the partner
    const gs = segs.find((s) => s.tag === 'GS')!.elements;
    expect([gs[0], gs[1], gs[2]]).toEqual(['FA', 'GATEWAYDEMO', 'NORTHWIND']);
    expect(segs.find((s) => s.tag === 'AK5')?.elements).toEqual(['A']);

    const after = await callJson(client, 'edi_getTransaction', { transactionId: 'TX-850-101' });
    expect(after.json.status).toBe('acknowledged');

    // A second acknowledgement of the same transaction fails at the upstream, and is recorded as such.
    const again = await callJson(client, 'edi_acknowledgeTransaction', { transactionId: 'TX-850-101' });
    const second = await gateway.approve(again.json.approvalId, 'edi-ops');
    expect(second.item.status).toBe('failed');
    expect(second.item.result?.status).toBe(409);
  });

  it('acknowledging without the edi:acknowledge scope is denied', async () => {
    const client = await connect(makeGateway(), principal(['edi:read']));
    const res = await callJson(client, 'edi_acknowledgeTransaction', { transactionId: 'TX-850-102' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('edi:acknowledge');
  });

  it('summarises a bare X12 document', () => {
    const summary = summarise('ISA*00*          *00*          *ZZ*A              *ZZ*B              *261201*1200*U*00401*000000001*0*P*>~GS*PO*A*B*20261201*1200*1*X*004010~ST*850*0001~BEG*00*SA*PO-1**20261201~PO1*1*2*EA*5.00**VP*X~SE*4*0001~GE*1*1~IEA*1*000000001~');
    expect(summary).toMatchObject({ transactionSet: '850', purchaseOrderNumber: 'PO-1', lineCount: 1, sender: 'A', receiver: 'B' });
  });
});
