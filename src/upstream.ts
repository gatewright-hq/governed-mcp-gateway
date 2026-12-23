/**
 * An upstream is just a fetch-shaped function. Real APIs use global fetch with
 * configured headers; the bundled mocks are in-process Hono apps so the demo
 * runs with no credentials and no network.
 */
import type { AdapterConfig } from './config.js';
import { substituteEnv } from './config.js';
import { createMockErp } from './mocks/erp.js';
import { createMockEdi } from './mocks/edi.js';
import type { Store } from './store.js';

export type Upstream = (req: Request) => Promise<Response>;

export interface ResolvedUpstream {
  baseUrl: string;
  fetch: Upstream;
}

export function resolveUpstream(
  adapter: AdapterConfig,
  specServerUrl: string | undefined,
  store: Store,
  env: Record<string, string | undefined>,
): ResolvedUpstream {
  const target = adapter.upstream ?? specServerUrl;
  if (!target) throw new Error(`Adapter "${adapter.name}" has no upstream and the spec has no servers[0].url`);

  if (target.startsWith('mock://')) {
    const which = target.slice('mock://'.length);
    const app = which === 'erp' ? createMockErp(store) : which === 'edi' ? createMockEdi(store) : null;
    if (!app) throw new Error(`Unknown mock upstream "${target}" (use mock://erp or mock://edi)`);
    return { baseUrl: `http://mock.${which}`, fetch: async (req) => app.fetch(req) };
  }

  const extraHeaders = Object.entries(adapter.upstreamHeaders ?? {}).map(([k, v]) => [k, substituteEnv(v, env)] as const);
  return {
    baseUrl: target,
    fetch: (req) => {
      const headers = new Headers(req.headers);
      for (const [k, v] of extraHeaders) headers.set(k, v);
      return fetch(new Request(req, { headers }));
    },
  };
}
