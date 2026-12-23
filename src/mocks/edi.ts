/**
 * Mock X12 EDI feed. Inbound 850 purchase orders, 810 invoices and 856 ship
 * notices from trading partners (parsed from the fixtures in fixtures/edi),
 * 997 acknowledgements both ways, and one exception tool that matches an
 * invoice to its order and ship notice. Writes: draft a 997, then send it.
 */
import { Hono } from 'hono';
import po77810 from '../../fixtures/edi/850-northwind-po77810.x12';
import asn55012 from '../../fixtures/edi/856-northwind-asn.x12';
import inv90331 from '../../fixtures/edi/810-northwind-inv90331.x12';
import po55021 from '../../fixtures/edi/850-contoso-po55021.x12';
import type { Store } from '../store.js';
import { matchInvoice } from './reconcile.js';
import { build997, describeAckStatus, parseInterchange, summarise, type AckStatus, type Interchange } from './x12.js';

interface Transaction {
  id: string;
  type: string; // 850, 810, 856
  partner: string; // ISA06
  interchangeControlNumber: string;
  receivedAt: string;
  status: 'received' | 'acknowledged';
  raw: string;
}

interface Acknowledgement {
  id: string;
  type: '997';
  status: 'draft' | 'sent';
  ackStatus: AckStatus;
  forTransactionId: string;
  partner: string;
  note?: string;
  raw: string;
  createdAt: string;
  sentAt?: string;
}

interface EdiState {
  transactions: Transaction[];
  acknowledgements: Acknowledgement[];
  nextControl: number;
}

const STATE_KEY = 'mock:edi:state';

export const FIXTURES: Array<{ raw: string; receivedAt: string }> = [
  { raw: po77810, receivedAt: '2026-12-18T09:30:00Z' },
  { raw: asn55012, receivedAt: '2026-12-19T10:30:00Z' },
  { raw: po55021, receivedAt: '2026-12-20T14:15:00Z' },
  { raw: inv90331, receivedAt: '2026-12-22T08:00:00Z' },
];

function fromFixture(raw: string, receivedAt: string): Transaction {
  const ix = parseInterchange(raw);
  const type = ix.groups[0]?.transactions[0]?.type ?? '000';
  return { id: `TX-${type}-${Number(ix.controlNumber)}`, type, partner: ix.sender, interchangeControlNumber: ix.controlNumber, receivedAt, status: 'received', raw };
}

function seed(): EdiState {
  const transactions = FIXTURES.map((f) => fromFixture(f.raw, f.receivedAt));
  // The ship notice was already acknowledged, so the 997 read tool has something to show from the start.
  const asn = transactions.find((t) => t.type === '856')!;
  asn.status = 'acknowledged';
  const ack: Acknowledgement = {
    id: 'ACK-997-5000',
    type: '997',
    status: 'sent',
    ackStatus: 'A',
    forTransactionId: asn.id,
    partner: asn.partner,
    raw: build997(parseInterchange(asn.raw), 'A', 5000, new Date('2026-12-19T11:00:00Z')),
    createdAt: '2026-12-19T11:00:00Z',
    sentAt: '2026-12-19T11:02:00Z',
  };
  return { transactions, acknowledgements: [ack], nextControl: 5001 };
}

const firstSet = (ix: Interchange) => ix.groups[0]?.transactions[0];
const withoutRaw = ({ raw: _raw, ...rest }: Transaction) => rest;
const summaryOf = (t: Transaction) => ({ transactionId: t.id, partner: t.partner, receivedAt: t.receivedAt, status: t.status, ...summarise(firstSet(parseInterchange(t.raw))!) });

export function createMockEdi(store: Store) {
  const app = new Hono();
  const load = async (): Promise<EdiState> => (await store.get<EdiState>(STATE_KEY)) ?? seed();
  const save = (s: EdiState) => store.put(STATE_KEY, s);
  const listType = (type: string) => async (c: { req: { query(n: string): string | undefined }; json: (b: unknown) => Response }) => {
    const s = await load();
    const partner = c.req.query('partner');
    return c.json(s.transactions.filter((t) => t.type === type && (!partner || t.partner === partner)).map(summaryOf));
  };

  app.get('/transactions', async (c) => {
    const s = await load();
    const { type, status, partner } = { type: c.req.query('type'), status: c.req.query('status'), partner: c.req.query('partner') };
    return c.json(s.transactions.filter((t) => (!type || t.type === type) && (!status || t.status === status) && (!partner || t.partner === partner)).map(withoutRaw));
  });

  app.get('/transactions/:transactionId', async (c) => {
    const s = await load();
    const t = s.transactions.find((x) => x.id === c.req.param('transactionId'));
    if (!t) return c.json({ error: 'transaction not found' }, 404);
    const ix = parseInterchange(t.raw);
    return c.json({ ...t, interchange: { ...ix, groups: undefined }, parsed: ix.groups.flatMap((g) => g.transactions.map(summarise)) });
  });

  app.get('/purchase-orders', listType('850'));
  app.get('/invoices', listType('810'));
  app.get('/ship-notices', listType('856'));

  app.get('/invoices/:invoiceNumber/mismatches', async (c) => {
    const s = await load();
    const summaries = s.transactions.map(summaryOf) as Array<Record<string, any>>;
    const invoice = summaries.find((x) => x.transactionSet === '810' && x.invoiceNumber === c.req.param('invoiceNumber'));
    if (!invoice) return c.json({ error: 'invoice not found' }, 404);
    const po = summaries.find((x) => x.transactionSet === '850' && x.purchaseOrderNumber === invoice.purchaseOrderNumber);
    const asn = summaries.find((x) => x.transactionSet === '856' && x.orders?.some((o: any) => o.purchaseOrderNumber === invoice.purchaseOrderNumber));
    return c.json(matchInvoice(invoice as any, po as any, asn as any));
  });

  app.get('/acknowledgements', async (c) => {
    const s = await load();
    const status = c.req.query('status');
    return c.json(s.acknowledgements.filter((a) => !status || a.status === status).map((a) => ({ ...a, summary: describeAckStatus(a.ackStatus) })));
  });

  app.get('/acknowledgements/:acknowledgementId', async (c) => {
    const s = await load();
    const a = s.acknowledgements.find((x) => x.id === c.req.param('acknowledgementId'));
    return a ? c.json({ ...a, summary: describeAckStatus(a.ackStatus), parsed: summarise(firstSet(parseInterchange(a.raw))!) }) : c.json({ error: 'acknowledgement not found' }, 404);
  });

  app.post('/acknowledgements/drafts', async (c) => {
    const s = await load();
    const body = (await c.req.json().catch(() => ({}))) as { transactionId?: string; status?: AckStatus; note?: string };
    const t = s.transactions.find((x) => x.id === body.transactionId);
    if (!t) return c.json({ error: 'transaction not found' }, 404);
    if (t.status === 'acknowledged') return c.json({ error: 'already acknowledged' }, 409);
    const status = body.status ?? 'A';
    if (!['A', 'R', 'E'].includes(status)) return c.json({ error: 'status must be A (accepted), R (rejected) or E (accepted with errors)' }, 400);
    if (s.acknowledgements.some((a) => a.forTransactionId === t.id && a.status === 'draft')) return c.json({ error: 'a draft already exists for this transaction' }, 409);
    const controlNumber = s.nextControl++;
    const ack: Acknowledgement = { id: `ACK-997-${controlNumber}`, type: '997', status: 'draft', ackStatus: status, forTransactionId: t.id, partner: t.partner, note: body.note, raw: build997(parseInterchange(t.raw), status, controlNumber), createdAt: new Date().toISOString() };
    s.acknowledgements.push(ack);
    await save(s);
    return c.json(ack, 201);
  });

  app.post('/acknowledgements/:acknowledgementId/send', async (c) => {
    const s = await load();
    const a = s.acknowledgements.find((x) => x.id === c.req.param('acknowledgementId'));
    if (!a) return c.json({ error: 'acknowledgement not found' }, 404);
    if (a.status === 'sent') return c.json({ error: 'already sent' }, 409);
    const t = s.transactions.find((x) => x.id === a.forTransactionId);
    a.status = 'sent';
    a.sentAt = new Date().toISOString();
    if (t) t.status = 'acknowledged';
    await save(s);
    return c.json({ ...a, deliveredTo: `${a.partner} (mock AS2 endpoint)` });
  });

  return app;
}
