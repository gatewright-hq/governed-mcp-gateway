/**
 * Mock X12 EDI feed: inbound 850 purchase orders and 810 invoices from trading
 * partners, exposed as reads, plus one write: send a 997 acknowledgement.
 */
import { Hono } from 'hono';
import type { Store } from '../store.js';
import { build997, summarise } from './x12.js';

interface Transaction {
  id: string;
  type: '850' | '810';
  partner: string;
  controlNumber: string;
  receivedAt: string;
  status: 'received' | 'acknowledged';
  raw: string;
}

interface Acknowledgement {
  id: string;
  type: '997';
  forTransactionId: string;
  status: 'A' | 'R';
  note?: string;
  raw: string;
  createdAt: string;
}

interface EdiState {
  transactions: Transaction[];
  acknowledgements: Acknowledgement[];
  nextControl: number;
}

const STATE_KEY = 'mock:edi:state';

const PO_850 =
  'ISA*00*          *00*          *ZZ*NORTHWIND      *ZZ*GATEWAYDEMO    *261218*0930*U*00401*000000101*0*P*>~' +
  'GS*PO*NORTHWIND*GATEWAYDEMO*20261218*0930*101*X*004010~' +
  'ST*850*0001~' +
  'BEG*00*SA*PO-77810**20261218~' +
  'REF*DP*042~' +
  'N1*ST*Northwind DC 3*92*DC3~' +
  'PO1*1*40*EA*31.00**VP*WIDGET-A~' +
  'PO1*2*200*EA*3.00**VP*GASKET-9~' +
  'CTT*2~' +
  'SE*8*0001~' +
  'GE*1*101~' +
  'IEA*1*000000101~';

const PO_850_B =
  'ISA*00*          *00*          *ZZ*CONTOSO        *ZZ*GATEWAYDEMO    *261220*1415*U*00401*000000102*0*P*>~' +
  'GS*PO*CONTOSO*GATEWAYDEMO*20261220*1415*102*X*004010~' +
  'ST*850*0001~' +
  'BEG*00*SA*PO-55021**20261220~' +
  'N1*ST*Contoso Hub East*92*HE1~' +
  'PO1*1*70*EA*8.00**VP*BRACKET-L~' +
  'CTT*1~' +
  'SE*6*0001~' +
  'GE*1*102~' +
  'IEA*1*000000102~';

const INV_810 =
  'ISA*00*          *00*          *ZZ*FABRIKAM       *ZZ*GATEWAYDEMO    *261222*0800*U*00401*000000201*0*P*>~' +
  'GS*IN*FABRIKAM*GATEWAYDEMO*20261222*0800*201*X*004010~' +
  'ST*810*0001~' +
  'BIG*20261222*INV-90331*20261201*PO-61007~' +
  'N1*RE*Fabrikam Foods~' +
  'IT1*1*23*EA*100.00**VP*CRATE-XL~' +
  'TDS*230000~' +
  'CTT*1~' +
  'SE*7*0001~' +
  'GE*1*201~' +
  'IEA*1*000000201~';

const seed = (): EdiState => ({
  nextControl: 5001,
  transactions: [
    { id: 'TX-850-101', type: '850', partner: 'NORTHWIND', controlNumber: '101', receivedAt: '2026-12-18T09:30:00Z', status: 'received', raw: PO_850 },
    { id: 'TX-850-102', type: '850', partner: 'CONTOSO', controlNumber: '102', receivedAt: '2026-12-20T14:15:00Z', status: 'received', raw: PO_850_B },
    { id: 'TX-810-201', type: '810', partner: 'FABRIKAM', controlNumber: '201', receivedAt: '2026-12-22T08:00:00Z', status: 'received', raw: INV_810 },
  ],
  acknowledgements: [],
});

export function createMockEdi(store: Store) {
  const app = new Hono();
  const load = async (): Promise<EdiState> => (await store.get<EdiState>(STATE_KEY)) ?? seed();
  const save = (s: EdiState) => store.put(STATE_KEY, s);
  const withoutRaw = ({ raw: _raw, ...rest }: Transaction) => rest;

  app.get('/transactions', async (c) => {
    const s = await load();
    const type = c.req.query('type');
    const status = c.req.query('status');
    return c.json(s.transactions.filter((t) => (!type || t.type === type) && (!status || t.status === status)).map(withoutRaw));
  });

  app.get('/transactions/:transactionId', async (c) => {
    const s = await load();
    const t = s.transactions.find((x) => x.id === c.req.param('transactionId'));
    return t ? c.json({ ...t, parsed: summarise(t.raw) }) : c.json({ error: 'transaction not found' }, 404);
  });

  app.post('/transactions/:transactionId/acknowledge', async (c) => {
    const s = await load();
    const t = s.transactions.find((x) => x.id === c.req.param('transactionId'));
    if (!t) return c.json({ error: 'transaction not found' }, 404);
    if (t.status === 'acknowledged') return c.json({ error: 'already acknowledged' }, 409);
    const body = (await c.req.json().catch(() => ({}))) as { status?: 'A' | 'R'; note?: string };
    const status = body.status ?? 'A';
    if (status !== 'A' && status !== 'R') return c.json({ error: 'status must be A (accepted) or R (rejected)' }, 400);
    const controlNumber = s.nextControl++;
    const ack: Acknowledgement = {
      id: `ACK-997-${controlNumber}`,
      type: '997',
      forTransactionId: t.id,
      status,
      note: body.note,
      raw: build997(t.raw, status, controlNumber),
      createdAt: new Date().toISOString(),
    };
    t.status = 'acknowledged';
    s.acknowledgements.push(ack);
    await save(s);
    return c.json(ack, 201);
  });

  app.get('/acknowledgements', async (c) => {
    const s = await load();
    return c.json(s.acknowledgements);
  });

  return app;
}
