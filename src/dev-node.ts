/**
 * Plain Node fallback for machines where `wrangler dev` cannot run (no workerd).
 *
 *   npm run dev:node
 *
 * Same gateway, same endpoints, in-memory store. The only difference is
 * authentication: there is no OAuth server in Node, so /mcp accepts one static
 * bearer token, DEV_AGENT_TOKEN from .dev.vars, standing in for one agent with
 * the scopes in DEV_AGENT_SCOPES (default: every scope). Never deploy this file.
 */
import { serve } from '@hono/node-server';
import { existsSync, readFileSync } from 'node:fs';
import { createApp, gatewayFor, type Ctx, type Env } from './app.js';
import type { Principal } from './gateway.js';
import { secretsMatch } from './util.js';

const env: Env = { ...process.env };
if (existsSync('.dev.vars')) {
  for (const line of readFileSync('.dev.vars', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2];
  }
}
const port = Number(env.PORT ?? 8787);
env.PUBLIC_URL ??= `http://localhost:${port}`;

const app = createApp();
const gateway = gatewayFor(env);
await gateway.init();
const allScopes = gateway.scopes();
const agentScopes = env.DEV_AGENT_SCOPES ? String(env.DEV_AGENT_SCOPES).split(',').map((s) => s.trim()).filter(Boolean) : allScopes;

const ctx = (props?: Principal): Ctx => ({ props, waitUntil() {}, passThroughOnException() {} }) as unknown as Ctx;

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/mcp') {
    const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    const expected = env.DEV_AGENT_TOKEN as string | undefined;
    if (!expected || !(await secretsMatch(token, expected))) {
      return Response.json(
        { error: 'invalid_token', hint: 'Node dev mode: send "Authorization: Bearer <DEV_AGENT_TOKEN from .dev.vars>". OAuth is only available under wrangler dev / Workers.' },
        { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="governed-mcp-gateway (node dev mode)"' } },
      );
    }
    return app.fetch(request, env, ctx({ clientId: 'dev-agent', userId: String(env.DEMO_USER ?? 'demo-user'), scopes: agentScopes }));
  }
  if (url.pathname === '/authorize' || url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/')) {
    return Response.json({ error: 'OAuth is not available in Node dev mode; run `npm run dev` (wrangler) for the OAuth 2.1 flow.' }, { status: 404 });
  }
  return app.fetch(request, env, ctx());
}

serve({ fetch: handle, port }, () => {
  console.log(`governed-mcp-gateway (Node dev mode) on http://localhost:${port}`);
  console.log(`  MCP endpoint : http://localhost:${port}/mcp   (Authorization: Bearer <DEV_AGENT_TOKEN>)`);
  console.log(`  agent scopes : ${agentScopes.join(', ')}`);
  console.log(`  approvals    : npm run approvals | npm run approve -- <id> | npm run reject -- <id>`);
});
