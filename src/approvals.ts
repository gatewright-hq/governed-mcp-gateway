/**
 * The approval queue. A write tool never reaches the upstream directly: it
 * produces a preview and an item here. A human (or a separately authenticated
 * approver system) approves or rejects; an approved item executes exactly once.
 */
import type { Store } from './store.js';
import type { Preview } from './dryrun.js';
import { newId } from './util.js';

export type ApprovalStatus = 'pending' | 'rejected' | 'executed' | 'failed';

export interface ApprovalItem {
  id: string;
  status: ApprovalStatus;
  createdAt: string;
  /** Who proposed it. */
  clientId: string;
  userId?: string;
  tool: string;
  adapter: string;
  operationId: string;
  args: Record<string, unknown>;
  payloadHash: string;
  preview: Preview;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
  /** Set once the upstream call has been made. */
  result?: { status: number; body: unknown; executedAt: string };
}

export class ApprovalQueue {
  constructor(private store: Store) {}

  async enqueue(item: Omit<ApprovalItem, 'id' | 'status' | 'createdAt'>): Promise<ApprovalItem> {
    const full: ApprovalItem = { id: newId(), status: 'pending', createdAt: new Date().toISOString(), ...item };
    await this.store.put(this.key(full.id), full);
    return full;
  }

  async get(id: string): Promise<ApprovalItem | null> {
    return this.store.get<ApprovalItem>(this.key(id));
  }

  async list(status?: ApprovalStatus): Promise<ApprovalItem[]> {
    const all = (await this.store.list<ApprovalItem>('approval:')).map((e) => e.value);
    return all.filter((i) => !status || i.status === status).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async save(item: ApprovalItem): Promise<void> {
    await this.store.put(this.key(item.id), item);
  }

  private key(id: string) {
    return `approval:${id}`;
  }
}
