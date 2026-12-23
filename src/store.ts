/**
 * Minimal key-value store used by the approval queue, the audit log and the
 * mock upstreams. Cloudflare KV in production, a Map for local tests.
 *
 * There is deliberately no `delete`: the audit log is append-only and the
 * approval queue only ever moves items forward (pending -> decided -> executed).
 */
export interface Store {
  get<T>(key: string): Promise<T | null>;
  put<T>(key: string, value: T): Promise<void>;
  /** Keys are returned in lexicographic order, like Cloudflare KV. */
  list<T>(prefix: string): Promise<Array<{ key: string; value: T }>>;
}

export class MemoryStore implements Store {
  private data = new Map<string, string>();

  async get<T>(key: string): Promise<T | null> {
    const raw = this.data.get(key);
    return raw === undefined ? null : (JSON.parse(raw) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, JSON.stringify(value));
  }

  async list<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    return [...this.data.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((key) => ({ key, value: JSON.parse(this.data.get(key)!) as T }));
  }
}

/** Cloudflare KV adapter. `KVNamespace` comes from @cloudflare/workers-types. */
export class KVStore implements Store {
  constructor(private kv: KVNamespace) {}

  async get<T>(key: string): Promise<T | null> {
    return (await this.kv.get(key, 'json')) as T | null;
  }

  async put<T>(key: string, value: T): Promise<void> {
    await this.kv.put(key, JSON.stringify(value));
  }

  async list<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    const out: Array<{ key: string; value: T }> = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix, cursor });
      for (const k of page.keys) {
        const value = (await this.kv.get(k.name, 'json')) as T | null;
        if (value !== null) out.push({ key: k.name, value });
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return out;
  }
}
