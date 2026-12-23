import { describe, expect, it } from 'vitest';
import { buildRequest, operationsFromSpec, parseSpec, validateArgs } from '../src/openapi.js';
import { bundledSpecs } from '../src/specs.js';
import { connect, makeGateway, principal } from './helpers.js';

describe('spec to tools', () => {
  const ops = operationsFromSpec(parseSpec(bundledSpecs['specs/mock-erp.yaml']));

  it('turns every operation into an operation with a kind', () => {
    expect(ops.map((o) => `${o.method} ${o.path} ${o.kind}`)).toEqual([
      'GET /orders read',
      'GET /orders/{orderId} read',
      'PATCH /orders/{orderId} write',
      'GET /credit-memos read',
      'POST /credit-memos write',
      'GET /credit-memos/{creditMemoId} read',
    ]);
  });

  it('generates a JSON schema with path params, query params and a resolved body', () => {
    const update = ops.find((o) => o.operationId === 'updateOrder')!;
    expect(update.inputSchema).toMatchObject({
      type: 'object',
      required: ['orderId', 'body'],
      properties: { orderId: { type: 'string' }, body: { type: 'object', properties: { status: { type: 'string' }, notes: { type: 'string' } } } },
    });
    const list = ops.find((o) => o.operationId === 'listOrders')!;
    expect(list.inputSchema).toMatchObject({ properties: { status: { type: 'string', enum: ['open', 'shipped', 'invoiced', 'cancelled'] } } });
    expect(list.inputSchema.required).toBeUndefined();
  });

  it('builds the upstream request from arguments', () => {
    const update = ops.find((o) => o.operationId === 'updateOrder')!;
    const req = buildRequest('http://mock.erp', update, { orderId: 'SO 1', body: { status: 'cancelled' } });
    expect(req.method).toBe('PATCH');
    expect(req.url).toBe('http://mock.erp/orders/SO%201');
    expect(req.headers.get('content-type')).toBe('application/json');
    const list = ops.find((o) => o.operationId === 'listOrders')!;
    expect(buildRequest('http://mock.erp/v1/', list, { status: 'open' }).url).toBe('http://mock.erp/v1/orders?status=open');
  });

  it('validates arguments loosely', () => {
    const create = ops.find((o) => o.operationId === 'createCreditMemo')!;
    expect(validateArgs(create, {})).toMatch(/missing required argument "body"/);
    expect(validateArgs(create, { body: {}, extra: 1 })).toMatch(/unknown argument "extra"/);
    expect(validateArgs(create, { body: 'nope' })).toMatch(/should be object/);
    expect(validateArgs(create, { body: { orderId: 'x', amount: 1 } })).toBeNull();
  });

  it('rejects non-3.x documents', () => {
    expect(() => parseSpec('swagger: "2.0"')).toThrow(/OpenAPI 3.x/);
  });

  it('lists tools over MCP with read/write annotations and scopes in the description', async () => {
    const client = await connect(makeGateway(), principal([]));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('erp_listOrders');
    expect(names).toContain('edi_draft_997');
    expect(names).toContain('edi_find_invoice_mismatches');
    expect(names).toContain('approvals_get');
    const read = tools.find((t) => t.name === 'erp_getOrder')!;
    const write = tools.find((t) => t.name === 'erp_createCreditMemo')!;
    expect(read.annotations?.readOnlyHint).toBe(true);
    expect(write.annotations?.readOnlyHint).toBe(false);
    expect(write.description).toContain('credits:propose');
    expect(write.description).toContain('human approval');
  });
});
