import { describe, expect, it } from 'vitest';
import { AuditLog, hashPayload } from '../src/audit.js';
import { MemoryStore } from '../src/store.js';

describe('audit log', () => {
  it('is append-only, ordered, and exports as JSON lines', async () => {
    const log = new AuditLog(new MemoryStore());
    const a = await log.append({ event: 'call', clientId: 'c1', tool: 't', result: { status: 'ok' } });
    const b = await log.append({ event: 'deny', clientId: 'c1', tool: 't', scope: 's', result: { status: 'denied' } });
    const entries = await log.entries();
    expect(entries.map((e) => e.id)).toEqual([a.id, b.id]);
    expect(entries[0].ts <= entries[1].ts).toBe(true);

    const lines = (await log.toJsonLines()).trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1])).toMatchObject({ event: 'deny', scope: 's' });
  });

  it('keeps write order for entries written in the same millisecond', async () => {
    const log = new AuditLog(new MemoryStore());
    const events = ['call', 'propose', 'reject', 'call', 'deny', 'call'] as const;
    const written = [];
    for (const event of events) written.push(await log.append({ event, clientId: 'c1', result: { status: 'ok' } }));
    const entries = await log.entries();
    expect(entries.map((e) => e.id)).toEqual(written.map((e) => e.id));
    expect(entries.map((e) => e.event)).toEqual([...events]);
  });

  it('hashes payloads independently of key order', async () => {
    expect(await hashPayload({ a: 1, b: { c: 2 } })).toBe(await hashPayload({ b: { c: 2 }, a: 1 }));
    expect(await hashPayload({ a: 1 })).not.toBe(await hashPayload({ a: 2 }));
  });
});
