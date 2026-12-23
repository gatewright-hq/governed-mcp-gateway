/**
 * Cloudflare Worker entry. The OAuth provider wraps the app: /mcp needs a
 * valid access token (and passes the grant's props as ctx.props); everything
 * else goes to the app directly.
 */
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { createApp, gatewayFor, type Env } from './app.js';
import { addConsentRoutes } from './consent.js';

const app = createApp();
addConsentRoutes(app);
let provider: { key: string; value: OAuthProvider<Env> } | undefined;

async function providerFor(env: Env): Promise<OAuthProvider<Env>> {
  const publicUrl = (env.PUBLIC_URL ?? 'http://localhost:8787').replace(/\/$/, '');
  if (provider?.key === publicUrl) return provider.value;
  const gateway = gatewayFor(env);
  await gateway.init();
  const value = new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: { fetch: (request, env, ctx) => app.fetch(request, env, ctx) },
    defaultHandler: { fetch: (request, env, ctx) => app.fetch(request, env, ctx) },
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register', // one client per agent, registered dynamically (RFC 7591)
    scopesSupported: gateway.scopes(), // everything this deployment can grant; the consent page picks per client
    resourceMetadata: { resource: `${publicUrl}/mcp`, authorization_servers: [publicUrl], resource_name: 'governed-mcp-gateway' },
    accessTokenTTL: 3600,
  });
  provider = { key: publicUrl, value };
  return value;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return (await providerFor(env)).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
