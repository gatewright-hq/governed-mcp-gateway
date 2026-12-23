/**
 * gateway.config.json shape. One entry per upstream system ("adapter").
 */
import type { Operation } from './openapi.js';

export interface AdapterConfig {
  /** Short name; tools are exposed as `<name>_<operationId>`. */
  name: string;
  /**
   * Where the OpenAPI document comes from: a bundled file listed in src/specs.ts
   * (e.g. "specs/mock-erp.yaml") or an http(s) URL fetched at runtime.
   */
  spec: string;
  /**
   * Base URL of the real API, or "mock://erp" / "mock://edi" for the bundled
   * sample upstreams. Overrides `servers[0].url` in the spec.
   */
  upstream?: string;
  /** Headers sent to the upstream. `${VAR}` is replaced from the Worker environment. */
  upstreamHeaders?: Record<string, string>;
  /** operationId -> scope. Anything not listed falls back to defaultScopes, then `<name>:<read|write>`. */
  scopes?: Record<string, string>;
  defaultScopes?: { read?: string; write?: string };
}

export interface GatewayConfig {
  adapters: AdapterConfig[];
}

export const BUILTIN_SCOPES = {
  approvalsRead: 'approvals:read',
} as const;

export function scopeFor(adapter: AdapterConfig, op: Operation): string {
  return adapter.scopes?.[op.operationId] ?? adapter.defaultScopes?.[op.kind] ?? `${adapter.name}:${op.kind}`;
}

export function toolName(adapter: AdapterConfig, op: Operation): string {
  return `${adapter.name}_${op.operationId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

export function substituteEnv(value: string, env: Record<string, string | undefined>): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => env[name] ?? '');
}
