import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import { createApp, type Env } from '../src/app.js';
import type { Principal } from '../src/gateway.js';
import { MemoryStore } from '../src/store.js';
import { ALL_SCOPES } from './helpers.js';

const env: Env = { APPROVER_TOKEN: 'secret-approver', PUBLIC_URL: 'http://localhost:8787' };
const ctx = (props?: Principal) => ({ props, waitUntil() {}, passThroughOnException() {} }) as unknown as ExecutionContext;
const approver = { authorization: 'Bearer secret-approver' };

function harness() {
  const app = createApp({ store: new MemoryStore() });
  const http = (path: string, init?: RequestInit, props?: Principal) => app.fetch(new Request(`http://localhost:8787${path}`, init), env, ctx(props));
  return { app, http };
}

async function mcpClient(http: ReturnType<typeof harness>['http'], props: Principal) {
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost:8787/mcp'), {
    fetch: async (url, init) => http(new URL(String(url)).pathname, init as RequestInit, props),
  });
  const client = new Client({ name: 'http-test', version: '0' });
  await client.connect(transport);
  return client;
}

describe('HTTP surface', () => {
  it('serves MCP over Streamable HTTP for an authenticated principal and 401s otherwise', async () => {
    const { http } = harness();
    expect((await http('/mcp', { method: 'POST' })).status).toBe(401);

    const client = await mcpClient(http, { clientId: 'agent-http', scopes: ALL_SCOPES });
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(5);
    const res = await client.callTool({ name: 'erp_getOrder', arguments: { orderId: 'SO-1001' } });
    expect(JSON.parse((res.content as any)[0].text).customer).toBe('Northwind Traders');
  });

  it('approver endpoints need the separate approver token, and the full loop works over HTTP', async () => {
    const { http } = harness();
    expect((await http('/approvals')).status).toBe(401);
    expect((await http('/approvals', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await http('/approvals', { headers: approver })).status).toBe(200);
    expect((await http('/audit')).status).toBe(401);

    const client = await mcpClient(http, { clientId: 'agent-http', scopes: ALL_SCOPES });
    const proposed = await client.callTool({ name: 'edi_draft_997', arguments: { body: { transactionId: 'TX-850-102' } } });
    const { approvalId } = JSON.parse((proposed.content as any)[0].text);

    const pending = (await (await http('/approvals?status=pending', { headers: approver })).json()) as unknown[];
    expect(pending).toEqual([expect.objectContaining({ id: approvalId, status: 'pending' })]);

    const approved = await http(`/approvals/${approvalId}/approve`, { method: 'POST', headers: approver });
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as { status: string }).status).toBe('executed');
    expect((await http(`/approvals/${approvalId}/approve`, { method: 'POST', headers: approver })).status).toBe(409);
    expect((await http(`/approvals/nope/approve`, { method: 'POST', headers: approver })).status).toBe(404);

    const audit = await (await http('/audit', { headers: approver })).text();
    const events = audit.trim().split('\n').map((l) => JSON.parse(l).event);
    expect(events).toEqual(['propose', 'approve', 'execute']);
  });

  it('refuses approver endpoints when no APPROVER_TOKEN is configured', async () => {
    const app = createApp({ store: new MemoryStore() });
    const res = await app.fetch(new Request('http://localhost:8787/approvals', { headers: approver }), {}, ctx());
    expect(res.status).toBe(503);
  });

  it('index is a readable page for browsers and lists every tool', async () => {
    const { http } = harness();
    const { tools } = (await (await http('/')).json()) as { tools: string[] };
    const page = await http('/', { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
    expect(page.headers.get('content-type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain('http://localhost:8787/mcp');
    for (const tool of tools) expect(html).toContain(`<code>${tool.split(' ')[0]}</code>`);
  });

  it('index lists endpoints and tools', async () => {
    const { http } = harness();
    const body = (await (await http('/')).json()) as { mcp: string; tools: string[] };
    expect(body.mcp).toBe('http://localhost:8787/mcp');
    expect(body.tools[0]).toBe('edi_list_transactions [read, edi:read]');
    expect(body.tools).toContain('edi_send_997 [write, edi:send]');
  });
});
