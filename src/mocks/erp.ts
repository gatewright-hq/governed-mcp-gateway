/**
 * Mock ERP: sales orders and credit memos. State lives in the gateway store so
 * an approved write is visible to the next read, even on a stateless Worker.
 */
import { Hono } from 'hono';
import type { Store } from '../store.js';

interface Order {
  id: string;
  customer: string;
  status: 'open' | 'shipped' | 'invoiced' | 'cancelled';
  currency: string;
  total: number;
  lines: Array<{ sku: string; description: string; qty: number; unitPrice: number }>;
  notes?: string;
}

interface CreditMemo {
  id: string;
  orderId: string;
  amount: number;
  reason: string;
  status: 'draft' | 'posted';
  createdAt: string;
}

interface ErpState {
  orders: Order[];
  creditMemos: CreditMemo[];
  nextMemo: number;
}

const STATE_KEY = 'mock:erp:state';

const seed = (): ErpState => ({
  nextMemo: 2002,
  orders: [
    {
      id: 'SO-1001',
      customer: 'Northwind Traders',
      status: 'shipped',
      currency: 'USD',
      total: 1840,
      lines: [
        { sku: 'WIDGET-A', description: 'Widget A, 12 pack', qty: 40, unitPrice: 31 },
        { sku: 'GASKET-9', description: 'Gasket 9mm', qty: 200, unitPrice: 3 },
      ],
    },
    {
      id: 'SO-1002',
      customer: 'Contoso Logistics',
      status: 'open',
      currency: 'USD',
      total: 560,
      lines: [{ sku: 'BRACKET-L', description: 'L-bracket, steel', qty: 70, unitPrice: 8 }],
    },
    {
      id: 'SO-1003',
      customer: 'Fabrikam Foods',
      status: 'invoiced',
      currency: 'EUR',
      total: 2300,
      lines: [{ sku: 'CRATE-XL', description: 'Crate XL', qty: 23, unitPrice: 100 }],
      notes: 'Customer reports 2 damaged crates.',
    },
  ],
  creditMemos: [
    { id: 'CM-2001', orderId: 'SO-1001', amount: 93, reason: 'Short shipment, 3 x WIDGET-A', status: 'posted', createdAt: '2026-11-30T10:00:00Z' },
  ],
});

export function createMockErp(store: Store) {
  const app = new Hono();
  const load = async (): Promise<ErpState> => (await store.get<ErpState>(STATE_KEY)) ?? seed();
  const save = (s: ErpState) => store.put(STATE_KEY, s);

  app.get('/orders', async (c) => {
    const s = await load();
    const status = c.req.query('status');
    return c.json(s.orders.filter((o) => !status || o.status === status));
  });

  app.get('/orders/:orderId', async (c) => {
    const s = await load();
    const order = s.orders.find((o) => o.id === c.req.param('orderId'));
    return order ? c.json(order) : c.json({ error: 'order not found' }, 404);
  });

  app.patch('/orders/:orderId', async (c) => {
    const s = await load();
    const order = s.orders.find((o) => o.id === c.req.param('orderId'));
    if (!order) return c.json({ error: 'order not found' }, 404);
    const body = (await c.req.json()) as Partial<Pick<Order, 'status' | 'notes'>>;
    if (body.status) order.status = body.status;
    if (body.notes !== undefined) order.notes = body.notes;
    await save(s);
    return c.json(order);
  });

  app.get('/credit-memos', async (c) => {
    const s = await load();
    const orderId = c.req.query('orderId');
    return c.json(s.creditMemos.filter((m) => !orderId || m.orderId === orderId));
  });

  app.get('/credit-memos/:creditMemoId', async (c) => {
    const s = await load();
    const memo = s.creditMemos.find((m) => m.id === c.req.param('creditMemoId'));
    return memo ? c.json(memo) : c.json({ error: 'credit memo not found' }, 404);
  });

  app.post('/credit-memos', async (c) => {
    const s = await load();
    const body = (await c.req.json()) as { orderId?: string; amount?: number; reason?: string };
    const order = s.orders.find((o) => o.id === body.orderId);
    if (!order) return c.json({ error: 'order not found' }, 404);
    if (typeof body.amount !== 'number' || body.amount <= 0) return c.json({ error: 'amount must be a positive number' }, 400);
    if (body.amount > order.total) return c.json({ error: `amount exceeds order total ${order.total}` }, 422);
    const memo: CreditMemo = {
      id: `CM-${s.nextMemo++}`,
      orderId: order.id,
      amount: body.amount,
      reason: body.reason ?? '',
      status: 'draft',
      createdAt: new Date().toISOString(),
    };
    s.creditMemos.push(memo);
    await save(s);
    return c.json(memo, 201);
  });

  return app;
}
