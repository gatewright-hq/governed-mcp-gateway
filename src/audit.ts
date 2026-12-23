/**
 * Append-only audit log. Every tool call, denial, proposal, decision and
 * execution lands here with who (client id), what (tool + payload hash),
 * when, and a reference to the result.
 */
import type { Store } from './store.js';
import { canonicalJson, newId, sha256Hex } from './util.js';

export type AuditEvent = 'call' | 'deny' | 'propose' | 'approve' | 'reject' | 'execute' | 'error';

export interface AuditEntry {
  id: string;
  ts: string; // ISO-8601
  event: AuditEvent;
  /** OAuth client id of the agent, or "approver" for human decisions. */
  clientId: string;
  userId?: string;
  tool?: string;
  scope?: string;
  /** sha256 of the canonical JSON of the tool arguments. The payload itself is not stored here. */
  payloadHash?: string;
  approvalId?: string;
  result: { status: 'ok' | 'denied' | 'pending' | 'executed' | 'rejected' | 'failed'; ref?: string; detail?: string };
}

export class AuditLog {
  constructor(private store: Store) {}

  async append(entry: Omit<AuditEntry, 'id' | 'ts'>): Promise<AuditEntry> {
    const full: AuditEntry = { id: newId(), ts: new Date().toISOString(), ...entry };
    // Timestamp first so KV returns entries in order; id second so two entries in the same millisecond never collide.
    await this.store.put(`audit:${full.ts}:${full.id}`, full);
    return full;
  }

  async entries(): Promise<AuditEntry[]> {
    return (await this.store.list<AuditEntry>('audit:')).map((e) => e.value);
  }

  /** JSON Lines export, one entry per line. */
  async toJsonLines(): Promise<string> {
    return (await this.entries()).map((e) => JSON.stringify(e)).join('\n') + '\n';
  }
}

export async function hashPayload(args: unknown): Promise<string> {
  return sha256Hex(canonicalJson(args ?? {}));
}
