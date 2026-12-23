import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import config from '../gateway.config.json';
import type { GatewayConfig } from '../src/config.js';
import { Gateway, type Principal } from '../src/gateway.js';
import { createMcpServer } from '../src/mcp.js';
import { MemoryStore } from '../src/store.js';

export const ALL_SCOPES = ['orders:read', 'orders:propose', 'credits:read', 'credits:propose', 'edi:read', 'edi:draft', 'edi:send', 'approvals:read'];

export function makeGateway(store = new MemoryStore()) {
  return new Gateway(config as unknown as GatewayConfig, store);
}

export const principal = (scopes: string[], clientId = 'agent-1'): Principal => ({ clientId, userId: 'demo-user', scopes });

/** Connect a real MCP client to the gateway over an in-memory transport. */
export async function connect(gateway: Gateway, who: Principal): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer(gateway, who).connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

export async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* plain text error */
  }
  return { isError: Boolean(res.isError), text, json: parsed as any };
}
