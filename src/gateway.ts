/**
 * The gateway engine: tools from specs, scope checks, dry-run writes, the
 * approval queue and the audit log. No HTTP or MCP here; see mcp.ts and app.ts.
 */
import { ApprovalQueue, type ApprovalItem } from './approvals.js';
import { AuditLog, hashPayload } from './audit.js';
import { BUILTIN_SCOPES, scopeFor, toolName, type AdapterConfig, type GatewayConfig } from './config.js';
import { buildPreview } from './dryrun.js';
import { buildRequest, operationsFromSpec, parseSpec, validateArgs, type JsonSchema, type Operation } from './openapi.js';
import { bundledSpecs } from './specs.js';
import type { Store } from './store.js';
import { resolveUpstream, type ResolvedUpstream } from './upstream.js';

export interface Principal {
  clientId: string;
  userId?: string;
  scopes: string[];
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  kind: 'read' | 'write';
  scope: string;
}

export interface ToolResult {
  ok: boolean;
  /** Serialisable result shown to the agent. */
  body: unknown;
  /** Set on denials and failures; becomes an MCP tool error. */
  error?: string;
}

interface Adapter {
  config: AdapterConfig;
  ops: Operation[];
  upstream: ResolvedUpstream;
}

export interface GatewayOptions {
  env?: Record<string, string | undefined>;
  /** Override how spec text is fetched (tests). Defaults to bundledSpecs + fetch for URLs. */
  loadSpec?: (ref: string) => Promise<string>;
}

const specCache = new Map<string, Operation[] & { serverUrl?: string }>();

export class Gateway {
  readonly audit: AuditLog;
  readonly approvals: ApprovalQueue;
  private adapters: Adapter[] = [];
  private ready: Promise<void> | null = null;

  constructor(
    private config: GatewayConfig,
    private store: Store,
    private options: GatewayOptions = {},
  ) {
    this.audit = new AuditLog(store);
    this.approvals = new ApprovalQueue(store);
  }

  /** Load specs once per Gateway instance (and cache parsed operations per process). */
  init(): Promise<void> {
    this.ready ??= (async () => {
      for (const config of this.config.adapters) {
        let ops = specCache.get(config.spec);
        if (!ops) {
          const doc = parseSpec(await this.loadSpec(config.spec));
          ops = Object.assign(operationsFromSpec(doc), { serverUrl: doc.servers?.[0]?.url });
          specCache.set(config.spec, ops);
        }
        const upstream = resolveUpstream(config, ops.serverUrl, this.store, this.options.env ?? {});
        this.adapters.push({ config, ops, upstream });
      }
    })();
    return this.ready;
  }

  private async loadSpec(ref: string): Promise<string> {
    if (this.options.loadSpec) return this.options.loadSpec(ref);
    if (bundledSpecs[ref]) return bundledSpecs[ref];
    if (/^https?:\/\//.test(ref)) {
      const res = await fetch(ref);
      if (!res.ok) throw new Error(`Could not fetch spec ${ref}: ${res.status}`);
      return res.text();
    }
    throw new Error(`Unknown spec "${ref}": add it to src/specs.ts or use a URL`);
  }

  /** Every tool the gateway exposes, including the built-in approval readers. */
  tools(): ToolDef[] {
    const defs: ToolDef[] = [];
    for (const a of this.adapters) {
      for (const op of a.ops) {
        const scope = scopeFor(a.config, op);
        defs.push({
          name: toolName(a.config, op),
          kind: op.kind,
          scope,
          inputSchema: op.inputSchema,
          description:
            op.kind === 'read'
              ? `${op.summary}. [read, scope: ${scope}]`
              : `${op.summary}. [write, scope: ${scope}] Does not execute: returns a dry-run preview and queues the change for human approval.`,
        });
      }
    }
    defs.push(
      {
        name: 'approvals_list',
        kind: 'read',
        scope: BUILTIN_SCOPES.approvalsRead,
        description: `List this client's proposed writes and their approval status. [read, scope: ${BUILTIN_SCOPES.approvalsRead}]`,
        inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['pending', 'rejected', 'executed', 'failed'] } }, additionalProperties: false },
      },
      {
        name: 'approvals_get',
        kind: 'read',
        scope: BUILTIN_SCOPES.approvalsRead,
        description: `Get one proposed write by id, including the execution result once approved. [read, scope: ${BUILTIN_SCOPES.approvalsRead}]`,
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      },
    );
    return defs;
  }

  /** All scopes this deployment can grant, for OAuth metadata and the consent page. */
  scopes(): string[] {
    return [...new Set(this.tools().map((t) => t.scope))].sort();
  }

  async call(principal: Principal, name: string, rawArgs: unknown): Promise<ToolResult> {
    await this.init();
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    const tool = this.tools().find((t) => t.name === name);
    const payloadHash = await hashPayload(args);
    const who = { clientId: principal.clientId, userId: principal.userId, tool: name, payloadHash };

    if (!tool) {
      await this.audit.append({ ...who, event: 'error', result: { status: 'failed', detail: 'unknown tool' } });
      return { ok: false, body: null, error: `Unknown tool "${name}"` };
    }

    if (!principal.scopes.includes(tool.scope)) {
      await this.audit.append({ ...who, event: 'deny', scope: tool.scope, result: { status: 'denied', detail: 'insufficient_scope' } });
      return {
        ok: false,
        body: null,
        error: `403 insufficient_scope: "${name}" requires scope "${tool.scope}". This token has: ${principal.scopes.join(', ') || '(none)'}.`,
      };
    }

    if (name === 'approvals_list' || name === 'approvals_get') return this.builtin(principal, name, args, who, tool.scope);

    const { adapter, op } = this.locate(name)!;
    const invalid = validateArgs(op, args);
    if (invalid) {
      await this.audit.append({ ...who, event: 'error', scope: tool.scope, result: { status: 'failed', detail: invalid } });
      return { ok: false, body: null, error: `Invalid arguments: ${invalid}` };
    }

    if (op.kind === 'read') {
      const res = await adapter.upstream.fetch(buildRequest(adapter.upstream.baseUrl, op, args));
      const body = await readBody(res);
      await this.audit.append({ ...who, event: 'call', scope: tool.scope, result: { status: res.ok ? 'ok' : 'failed', ref: `HTTP ${res.status}` } });
      return res.ok ? { ok: true, body } : { ok: false, body, error: `Upstream returned ${res.status}` };
    }

    // Write: dry-run only. The upstream is never called with the write here.
    const preview = await buildPreview(adapter.upstream.baseUrl, op, adapter.ops, args, adapter.upstream.fetch);
    const item = await this.approvals.enqueue({
      clientId: principal.clientId,
      userId: principal.userId,
      tool: name,
      adapter: adapter.config.name,
      operationId: op.operationId,
      args,
      payloadHash,
      preview,
    });
    await this.audit.append({ ...who, event: 'propose', scope: tool.scope, approvalId: item.id, result: { status: 'pending', ref: item.id } });
    return {
      ok: true,
      body: {
        status: 'pending_approval',
        approvalId: item.id,
        message: 'Dry run only. Nothing was written. A human must approve this change before it executes. Poll approvals_get with this id.',
        preview,
      },
    };
  }

  /** Approve and execute exactly once. `decidedBy` is the approver's identity for the audit log. */
  async approve(id: string, decidedBy: string): Promise<{ item: ApprovalItem; conflict?: string }> {
    await this.init();
    const item = await this.approvals.get(id);
    if (!item) throw new NotFound(`approval ${id} not found`);
    if (item.status !== 'pending') return { item, conflict: `already ${item.status}` };

    const located = this.locate(item.tool);
    if (!located) throw new Error(`tool ${item.tool} no longer exists`);
    const { adapter, op } = located;

    item.status = 'executed';
    item.decidedAt = new Date().toISOString();
    item.decidedBy = decidedBy;
    await this.approvals.save(item); // mark first, so a retry cannot execute twice
    await this.audit.append({ clientId: decidedBy, event: 'approve', tool: item.tool, payloadHash: item.payloadHash, approvalId: id, result: { status: 'ok', detail: `proposed by ${item.clientId}` } });

    try {
      const res = await adapter.upstream.fetch(buildRequest(adapter.upstream.baseUrl, op, item.args));
      item.result = { status: res.status, body: await readBody(res), executedAt: new Date().toISOString() };
      if (!res.ok) item.status = 'failed';
    } catch (err) {
      item.status = 'failed';
      item.result = { status: 0, body: { error: (err as Error).message }, executedAt: new Date().toISOString() };
    }
    await this.approvals.save(item);
    await this.audit.append({
      clientId: item.clientId,
      userId: item.userId,
      event: 'execute',
      tool: item.tool,
      payloadHash: item.payloadHash,
      approvalId: id,
      result: { status: item.status === 'executed' ? 'executed' : 'failed', ref: `HTTP ${item.result.status}`, detail: `approved by ${decidedBy}` },
    });
    return { item };
  }

  async reject(id: string, decidedBy: string, reason?: string): Promise<{ item: ApprovalItem; conflict?: string }> {
    await this.init();
    const item = await this.approvals.get(id);
    if (!item) throw new NotFound(`approval ${id} not found`);
    if (item.status !== 'pending') return { item, conflict: `already ${item.status}` };
    item.status = 'rejected';
    item.decidedAt = new Date().toISOString();
    item.decidedBy = decidedBy;
    item.reason = reason;
    await this.approvals.save(item);
    await this.audit.append({ clientId: decidedBy, event: 'reject', tool: item.tool, payloadHash: item.payloadHash, approvalId: id, result: { status: 'rejected', detail: reason ?? `proposed by ${item.clientId}` } });
    return { item };
  }

  private locate(name: string): { adapter: Adapter; op: Operation } | null {
    for (const adapter of this.adapters) {
      const op = adapter.ops.find((o) => toolName(adapter.config, o) === name);
      if (op) return { adapter, op };
    }
    return null;
  }

  private async builtin(principal: Principal, name: string, args: Record<string, unknown>, who: { clientId: string; userId?: string; tool: string; payloadHash: string }, scope: string): Promise<ToolResult> {
    // Agents only see their own proposals; the approver endpoints see everything.
    const mine = (i: ApprovalItem) => i.clientId === principal.clientId;
    let body: unknown;
    if (name === 'approvals_list') {
      body = (await this.approvals.list(args.status as ApprovalItem['status'] | undefined)).filter(mine).map(summary);
    } else {
      const item = await this.approvals.get(String(args.id ?? ''));
      if (!item || !mine(item)) {
        await this.audit.append({ ...who, event: 'call', scope, result: { status: 'failed', detail: 'not found' } });
        return { ok: false, body: null, error: `approval "${args.id}" not found` };
      }
      body = item;
    }
    await this.audit.append({ ...who, event: 'call', scope, result: { status: 'ok' } });
    return { ok: true, body };
  }
}

export class NotFound extends Error {}

function summary(i: ApprovalItem) {
  return { id: i.id, status: i.status, tool: i.tool, createdAt: i.createdAt, decidedAt: i.decidedAt, kind: i.preview.kind };
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
