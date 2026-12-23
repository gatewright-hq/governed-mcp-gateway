/**
 * OAuth consent page. Lives apart from app.ts because the Cloudflare OAuth
 * library needs the Workers runtime, and the rest of the app is tested in Node.
 *
 * This demo has no login: whoever opens the page is DEMO_USER. Replace the
 * two handlers' "userId" with your identity provider's session.
 */
import type { Hono } from 'hono';
import { AuthorizationError, CimdFetchError, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { gatewayFor, type Env } from './app.js';
import type { Principal } from './gateway.js';

export function addConsentRoutes(app: Hono<{ Bindings: Env }>) {
  // ---- OAuth consent page ---------------------------------------------------
  app.get('/authorize', async (c) => {
    const oauth = c.env.OAUTH_PROVIDER;
    if (!oauth) return c.text('OAuth provider not configured', 500);
    try {
      const request = await oauth.parseAuthRequest(c.req.raw);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      const g = gatewayFor(c.env);
      await g.init();
      consent.headers.set('content-type', 'text/html; charset=utf-8');
      return new Response(consentPage(details, consent.handle, g.scopes(), c.env.DEMO_USER ?? 'demo-user'), { headers: consent.headers });
    } catch (err) {
      return oauthError(err);
    }
  });

  app.post('/authorize', async (c) => {
    const oauth = c.env.OAUTH_PROVIDER;
    if (!oauth) return c.text('OAuth provider not configured', 500);
    try {
      const form = await c.req.formData();
      const handle = String(form.get('handle') ?? '');
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(c.req.raw, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const scope = form.getAll('scope').map(String);
      const approved = await oauth.approveConsent(c.req.raw, handle, { scope });
      // This demo has no login: the consent click is the "user". Plug your IdP in here.
      const userId = c.env.DEMO_USER ?? 'demo-user';
      const props: Principal = { clientId: approved.request.clientId, userId, scopes: approved.request.scope };
      const { redirectTo } = await oauth.completeAuthorization({ request: approved.request, userId, metadata: {}, scope: approved.request.scope, props });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    } catch (err) {
      return oauthError(err);
    }
  });

}

function oauthError(err: unknown): Response {
  if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
  if (err instanceof AuthorizationError || err instanceof CimdFetchError) {
    const message = err instanceof AuthorizationError ? err.description : 'This app could not be verified.';
    return new Response(escapeHtml(message), { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  throw err;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Everything from the client (name, scopes) is attacker-controlled and escaped. */
function consentPage(details: ConsentDescription, handle: string, catalogue: string[], userId: string): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.` : 'This client registered itself; its name is not verified.';
  const requested = new Set(details.scope);
  const checkAll = requested.size === 0;
  const scopes = catalogue
    .map((s) => `<label><input type="checkbox" name="scope" value="${escapeHtml(s)}" ${checkAll || requested.has(s) ? 'checked' : ''}> <code>${escapeHtml(s)}</code></label>`)
    .join('<br>');
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize ${name}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222}code{background:#f3f3f3;padding:1px 4px;border-radius:3px}button{padding:.5rem 1rem;margin-right:.5rem}.warn{background:#fff6d6;padding:.6rem;border-radius:4px}</style>
<h1>Allow <em>${name}</em> to use this gateway?</h1>
<p>${origin} Tokens will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="warn">This sends access to an app on your computer. Continue only if you just started connecting from it.</p>' : ''}
<p>Signed in as <code>${escapeHtml(userId)}</code> (demo: there is no login; replace this page with your identity provider).</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <p><strong>Scopes to grant.</strong> Untick a scope to see the agent get a 403 on those tools.</p>
  <p>${scopes}</p>
  <p><button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></p>
</form>`;
}
