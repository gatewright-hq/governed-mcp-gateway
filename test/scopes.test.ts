import { describe, expect, it } from 'vitest';
import { callJson, connect, makeGateway, principal } from './helpers.js';

describe('scopes', () => {
  it('denies a read tool without its scope and writes an audit entry', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(['credits:read'], 'agent-no-orders'));

    const denied = await callJson(client, 'erp_listOrders');
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/403 insufficient_scope/);
    expect(denied.text).toContain('orders:read');

    const entries = await gateway.audit.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ event: 'deny', clientId: 'agent-no-orders', tool: 'erp_listOrders', scope: 'orders:read', result: { status: 'denied' } });
    expect(entries[0].payloadHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('denies a write tool without its scope and queues nothing', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(['orders:read', 'credits:read']));
    const denied = await callJson(client, 'erp_createCreditMemo', { body: { orderId: 'SO-1001', amount: 10 } });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('credits:propose');
    expect(await gateway.approvals.list()).toHaveLength(0);
  });

  it('allows a read tool with its scope and records the call', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(['orders:read']));
    const res = await callJson(client, 'erp_listOrders', { status: 'open' });
    expect(res.isError).toBe(false);
    expect(res.json).toEqual([expect.objectContaining({ id: 'SO-1002', status: 'open' })]);
    const entries = await gateway.audit.entries();
    expect(entries[0]).toMatchObject({ event: 'call', tool: 'erp_listOrders', result: { status: 'ok', ref: 'HTTP 200' } });
  });

  it('unknown tools are errors, not crashes', async () => {
    const client = await connect(makeGateway(), principal(['orders:read']));
    const res = await callJson(client, 'erp_nope');
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Unknown tool/);
  });

  it('every tool has a scope from the config or the default', () => {
    const gateway = makeGateway();
    return gateway.init().then(() => {
      for (const t of gateway.tools()) expect(t.scope).toMatch(/^[a-z]+:[a-z]+$/);
      expect(gateway.scopes()).toEqual(['approvals:read', 'credits:propose', 'credits:read', 'edi:draft', 'edi:read', 'edi:send', 'orders:propose', 'orders:read']);
    });
  });
});
