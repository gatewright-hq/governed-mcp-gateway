/**
 * Dry-run previews for write operations.
 *
 * The preview is what a human sees in the approval queue, so it has to be
 * honest about what will happen: method, URL, body, and where possible the
 * current state of the resource and a field-level diff against it.
 */
import { buildRequest, type Operation } from './openapi.js';
import type { Upstream } from './upstream.js';

export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface Preview {
  /** What kind of change this is, inferred from the HTTP method. */
  kind: 'create' | 'update' | 'delete' | 'action';
  request: { method: string; url: string; body?: unknown };
  /** Current state of the resource, when a GET exists on the same path (or the parent path of an action). */
  current?: unknown;
  /** Field-level diff for updates: only fields the body would change. */
  changes?: FieldChange[];
  /** The object that would be created, for POSTs that carry a body. */
  proposed?: unknown;
  note?: string;
}

export async function buildPreview(
  baseUrl: string,
  op: Operation,
  allOps: Operation[],
  args: Record<string, unknown>,
  upstream: Upstream,
): Promise<Preview> {
  const req = buildRequest(baseUrl, op, args);
  const body = args.body;
  const kind: Preview['kind'] =
    op.method === 'DELETE' ? 'delete' : op.method === 'PUT' || op.method === 'PATCH' ? 'update' : body !== undefined && !op.path.includes('{') ? 'create' : 'action';

  const preview: Preview = { kind, request: { method: op.method, url: req.url, body } };

  // If the spec has a GET on the same path (or its parent, for /things/{id}/verb actions), read the current
  // state so the approver sees what the change applies to.
  const parentPath = op.path.replace(/\/[^/{}]+$/, '');
  const reader = allOps.find((o) => o.kind === 'read' && o.path === op.path) ?? (kind === 'action' ? allOps.find((o) => o.kind === 'read' && o.path === parentPath) : undefined);
  if (reader) {
    try {
      const res = await upstream(buildRequest(baseUrl, reader, args));
      if (res.ok) {
        preview.current = await res.json();
        if (kind === 'update' && body && typeof body === 'object') preview.changes = diff(preview.current, body as Record<string, unknown>);
      } else {
        preview.note = `Current state unavailable: upstream returned ${res.status}`;
      }
    } catch (err) {
      preview.note = `Current state unavailable: ${(err as Error).message}`;
    }
  }
  if (kind === 'create' || kind === 'action') preview.proposed = body;
  return preview;
}

export function diff(current: unknown, proposed: Record<string, unknown>): FieldChange[] {
  const cur = (current && typeof current === 'object' ? current : {}) as Record<string, unknown>;
  const changes: FieldChange[] = [];
  for (const [field, to] of Object.entries(proposed)) {
    const from = cur[field];
    if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ field, from, to });
  }
  return changes;
}
