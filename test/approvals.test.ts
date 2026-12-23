import { describe, expect, it } from 'vitest';
import { ALL_SCOPES, callJson, connect, makeGateway, principal } from './helpers.js';

describe('dry-run and approval', () => {
  it('a write tool returns a preview, queues an item and does not touch the upstream', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(ALL_SCOPES));

    const res = await callJson(client, 'erp_createCreditMemo', { body: { orderId: 'SO-1003', amount: 200, reason: '2 damaged crates' } });
    expect(res.isError).toBe(false);
    expect(res.json.status).toBe('pending_approval');
    expect(res.json.preview).toMatchObject({ kind: 'create', request: { method: 'POST', url: 'http://mock.erp/credit-memos' }, proposed: { orderId: 'SO-1003', amount: 200 } });

    // Nothing written upstream.
    const memos = await callJson(client, 'erp_listCreditMemos', { orderId: 'SO-1003' });
    expect(memos.json).toEqual([]);

    const pending = await gateway.approvals.list('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ id: res.json.approvalId, tool: 'erp_createCreditMemo', clientId: 'agent-1', status: 'pending' });

    const events = (await gateway.audit.entries()).map((e) => e.event);
    expect(events).toEqual(['propose', 'call']);
  });

  it('an update preview shows current state and a field-level diff', async () => {
    const client = await connect(makeGateway(), principal(ALL_SCOPES));
    const res = await callJson(client, 'erp_updateOrder', { orderId: 'SO-1002', body: { status: 'cancelled', notes: 'customer withdrew' } });
    expect(res.json.preview.kind).toBe('update');
    expect(res.json.preview.current).toMatchObject({ id: 'SO-1002', status: 'open' });
    expect(res.json.preview.changes).toEqual([
      { field: 'status', from: 'open', to: 'cancelled' },
      { field: 'notes', from: undefined, to: 'customer withdrew' },
    ]);
  });

  it('approving executes the upstream call exactly once and records the result', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(ALL_SCOPES));
    const proposed = await callJson(client, 'erp_createCreditMemo', { body: { orderId: 'SO-1003', amount: 200, reason: '2 damaged crates' } });
    const id = proposed.json.approvalId as string;

    const first = await gateway.approve(id, 'ops@agency');
    expect(first.conflict).toBeUndefined();
    expect(first.item).toMatchObject({ status: 'executed', decidedBy: 'ops@agency', result: { status: 201, body: { orderId: 'SO-1003', amount: 200, status: 'draft' } } });

    const second = await gateway.approve(id, 'ops@agency');
    expect(second.conflict).toBe('already executed');

    // Exactly one memo exists upstream now, and the agent can see the outcome through approvals_get.
    const memos = await callJson(client, 'erp_listCreditMemos', { orderId: 'SO-1003' });
    expect(memos.json).toHaveLength(1);
    const status = await callJson(client, 'approvals_get', { id });
    expect(status.json).toMatchObject({ id, status: 'executed', result: { status: 201 } });

    const events = (await gateway.audit.entries()).map((e) => [e.event, e.clientId]);
    expect(events).toEqual([
      ['propose', 'agent-1'],
      ['approve', 'ops@agency'],
      ['execute', 'agent-1'],
      ['call', 'agent-1'],
      ['call', 'agent-1'],
    ]);
  });

  it('rejecting never calls the upstream and cannot be approved afterwards', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(ALL_SCOPES));
    const proposed = await callJson(client, 'erp_updateOrder', { orderId: 'SO-1002', body: { status: 'cancelled' } });
    const id = proposed.json.approvalId as string;

    const rejected = await gateway.reject(id, 'ops@agency', 'customer confirmed order');
    expect(rejected.item).toMatchObject({ status: 'rejected', reason: 'customer confirmed order' });
    expect((await gateway.approve(id, 'ops@agency')).conflict).toBe('already rejected');

    const order = await callJson(client, 'erp_getOrder', { orderId: 'SO-1002' });
    expect(order.json.status).toBe('open');
    expect((await gateway.audit.entries()).map((e) => e.event)).toEqual(['propose', 'reject', 'call']);
  });

  it('an upstream failure on execution is recorded as failed, not retried', async () => {
    const gateway = makeGateway();
    const client = await connect(gateway, principal(ALL_SCOPES));
    const proposed = await callJson(client, 'erp_createCreditMemo', { body: { orderId: 'SO-1002', amount: 99999 } });
    const { item } = await gateway.approve(proposed.json.approvalId, 'ops@agency');
    expect(item.status).toBe('failed');
    expect(item.result?.status).toBe(422);
    expect((await gateway.audit.entries()).find((e) => e.event === 'execute')?.result).toMatchObject({ status: 'failed', ref: 'HTTP 422' });
  });

  it('agents only see their own proposals', async () => {
    const gateway = makeGateway();
    const a = await connect(gateway, principal(ALL_SCOPES, 'agent-a'));
    const b = await connect(gateway, principal(ALL_SCOPES, 'agent-b'));
    const proposed = await callJson(a, 'erp_updateOrder', { orderId: 'SO-1001', body: { notes: 'x' } });
    expect((await callJson(b, 'approvals_list')).json).toEqual([]);
    expect((await callJson(b, 'approvals_get', { id: proposed.json.approvalId })).isError).toBe(true);
    expect((await callJson(a, 'approvals_list')).json).toHaveLength(1);
  });
});
