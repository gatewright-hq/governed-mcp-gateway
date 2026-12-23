/**
 * HTTP surface (Hono):
 *   /mcp                       MCP endpoint. Reached only with a valid OAuth token (ctx.props set by the provider).
 *   /authorize                 OAuth consent page (src/consent.ts, mounted by the Worker entry).
 *   /approvals, /audit, /tools Approver endpoints, protected by a separate bearer token (APPROVER_TOKEN).
 *   /                          Index.
 */
import { Hono } from 'hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import config from '../gateway.config.json';
import type { GatewayConfig } from './config.js';
import { Gateway, NotFound, type Principal } from './gateway.js';
import { landingPage } from './landing.js';
import { createMcpServer, SERVER_INFO } from './mcp.js';
import { KVStore, MemoryStore, type Store } from './store.js';
import { secretsMatch } from './util.js';

export interface Env {
  OAUTH_KV?: KVNamespace;
  GATEWAY_KV?: KVNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;
  PUBLIC_URL?: string;
  APPROVER_TOKEN?: string;
  DEMO_USER?: string;
  [key: string]: unknown;
}

export type Ctx = ExecutionContext & { props?: Principal };

const memory = new MemoryStore(); // local fallback when no KV binding exists (tests, plain node)

export function storeFor(env: Env, override?: Store): Store {
  return override ?? (env.GATEWAY_KV ? new KVStore(env.GATEWAY_KV) : memory);
}

export function gatewayFor(env: Env, override?: Store): Gateway {
  return new Gateway(config as unknown as GatewayConfig, storeFor(env, override), { env: env as Record<string, string | undefined> });
}

export function createApp(options: { store?: Store } = {}) {
  const app = new Hono<{ Bindings: Env }>();
  const gateway = (env: Env) => gatewayFor(env, options.store);
  app.get('/health', (c) => c.json({ ok: true }));

  app.get('/', async (c) => {
    const g = gateway(c.env);
    await g.init();
    const base = c.env.PUBLIC_URL ?? new URL(c.req.url).origin;
    c.header('Vary', 'Accept');
    if (c.req.header('accept')?.includes('text/html')) return c.html(landingPage(base, g.tools()));
    return c.json({
      ...SERVER_INFO,
      mcp: `${base}/mcp`,
      oauth: { authorize: `${base}/authorize`, metadata: `${base}/.well-known/oauth-authorization-server` },
      approver: { approvals: `${base}/approvals`, audit: `${base}/audit`, tools: `${base}/tools`, auth: 'Authorization: Bearer <APPROVER_TOKEN>' },
      tools: g.tools().map((t) => `${t.name} [${t.kind}, ${t.scope}]`),
    });
  });

  // ---- MCP -----------------------------------------------------------------
  app.all('/mcp', async (c) => {
    const principal = (c.executionCtx as Ctx).props;
    if (!principal?.clientId) return c.json({ error: 'unauthorized' }, 401);
    const server = createMcpServer(gateway(c.env), principal);
    // Stateless: Workers keep no session memory, so every request is self-contained and answered as JSON.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });

  // ---- Approver endpoints (separate credential from the agent's OAuth token) ----
  app.use('/approvals/*', requireApprover);
  app.use('/approvals', requireApprover);
  app.use('/audit', requireApprover);
  app.use('/tools', requireApprover);

  app.get('/tools', async (c) => {
    const g = gateway(c.env);
    await g.init();
    return c.json(g.tools());
  });

  app.get('/approvals', async (c) => {
    const status = c.req.query('status') as 'pending' | 'rejected' | 'executed' | 'failed' | undefined;
    return c.json(await gateway(c.env).approvals.list(status));
  });

  app.get('/approvals/:id', async (c) => {
    const item = await gateway(c.env).approvals.get(c.req.param('id'));
    return item ? c.json(item) : c.json({ error: 'not found' }, 404);
  });

  app.post('/approvals/:id/approve', async (c) => {
    try {
      const { item, conflict } = await gateway(c.env).approve(c.req.param('id'), 'approver');
      return conflict ? c.json({ error: conflict, item }, 409) : c.json(item);
    } catch (err) {
      if (err instanceof NotFound) return c.json({ error: err.message }, 404);
      throw err;
    }
  });

  app.post('/approvals/:id/reject', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    try {
      const { item, conflict } = await gateway(c.env).reject(c.req.param('id'), 'approver', body.reason);
      return conflict ? c.json({ error: conflict, item }, 409) : c.json(item);
    } catch (err) {
      if (err instanceof NotFound) return c.json({ error: err.message }, 404);
      throw err;
    }
  });

  app.get('/audit', async (c) => {
    const lines = await gateway(c.env).audit.toJsonLines();
    return c.body(lines, 200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
  });

  return app;
}

async function requireApprover(c: { env: Env; req: { header(name: string): string | undefined }; json: (b: unknown, s: 401 | 503) => Response }, next: () => Promise<void>) {
  const expected = c.env.APPROVER_TOKEN;
  if (!expected) return c.json({ error: 'APPROVER_TOKEN is not configured on this deployment' }, 503);
  const presented = c.req.header('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  if (!(await secretsMatch(presented, expected))) return c.json({ error: 'approver token required' }, 401);
  await next();
}
