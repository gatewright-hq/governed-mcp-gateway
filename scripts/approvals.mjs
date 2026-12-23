// Tiny approver CLI for local use:
//   npm run approvals            list pending items
//   npm run approve -- <id>      approve and execute
//   npm run reject -- <id> [reason]
// Reads APPROVER_TOKEN from .dev.vars (or the environment) and GATEWAY_URL (default http://localhost:8787).
import { existsSync, readFileSync } from 'node:fs';

const [, , command, id, ...rest] = process.argv;
const env = { ...process.env };
if (existsSync('.dev.vars')) {
  for (const line of readFileSync('.dev.vars', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !env[m[1]]) env[m[1]] = m[2];
  }
}
const base = env.GATEWAY_URL ?? 'http://localhost:8787';
const headers = { authorization: `Bearer ${env.APPROVER_TOKEN ?? ''}`, 'content-type': 'application/json' };

async function call(path, init) {
  const res = await fetch(base + path, { headers, ...init });
  const text = await res.text();
  console.log(`${init?.method ?? 'GET'} ${path} -> ${res.status}`);
  console.log(text);
  if (!res.ok) process.exit(1);
}

if (command === 'list') await call('/approvals?status=pending');
else if (command === 'approve' && id) await call(`/approvals/${id}/approve`, { method: 'POST' });
else if (command === 'reject' && id) await call(`/approvals/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason: rest.join(' ') || undefined }) });
else {
  console.error('usage: node scripts/approvals.mjs list | approve <id> | reject <id> [reason]');
  process.exit(2);
}
