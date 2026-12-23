# governed-mcp-gateway

Turn any OpenAPI 3.x spec into MCP tools that an AI agent can use **without being able to write to your client's ERP, CRM or EDI by itself**.

Every operation in the spec becomes a tool. Reads run straight through. Writes never do: they come back as a dry-run preview, land in an approval queue, and only execute once a human (or a separately authenticated approver system) approves them. Every call, denial, approval and execution is written to an append-only audit log. Agents authenticate with OAuth 2.1 and PKCE, one client per agent, with per-tool scopes.

It runs on the Cloudflare Workers free tier, or on plain Node for a local demo. Two sample adapters are included, a mock ERP (orders, credit memos) and a mock X12 EDI feed (850 purchase orders, 810 invoices, 997 acknowledgements), so the whole thing works end to end with no credentials and no network.

This is a reference implementation, kept deliberately small (about 1,500 lines of TypeScript) so it can be read in an afternoon and adapted to a real system in days. MIT licensed, by [Gatewright](https://github.com/gatewright).

## What you get

| Control | What it does |
|---|---|
| **Spec to tools** | Load an OpenAPI 3.x document (YAML or JSON). Each operation becomes an MCP tool with a generated JSON Schema. `GET` operations are read tools; everything else is a write tool. |
| **Scopes** | `gateway.config.json` maps each operation to a scope string such as `orders:read` or `credits:propose`. A call without the scope gets a `403 insufficient_scope` tool error and an audit entry. |
| **Dry-run on every write** | Write tools never call the upstream with the write. They return a preview (method, URL, body, the resource's current state and a field-level diff where the spec has a matching `GET`) and queue an approval item. |
| **Approval queue** | Pending writes live in Cloudflare KV (in memory for local dev). `approve` and `reject` endpoints are protected by a separate credential, so an agent can never approve its own change. An approved item executes the upstream call exactly once and records the result. |
| **Audit log** | Append-only: who (OAuth client id), what (tool, SHA-256 of the arguments), when, outcome and a reference. Exportable as JSON Lines from `/audit`. |
| **OAuth 2.1 + PKCE** | Cloudflare's `workers-oauth-provider`. Agents register dynamically (RFC 7591), one client per agent; tokens carry exactly the scopes granted on the consent page. |
| **Sample adapters** | Mock ERP and mock X12 EDI feed, with state in the same store, so an approved write is visible to the next read. |
| **Tests** | `npm test` runs vitest against the real MCP protocol (in-memory transport and Streamable HTTP) covering scope denial, dry-run, approval execution, rejection, failure handling and audit entries. |

## 5-minute local quickstart

Requirements: Node 20 or newer.

```bash
git clone https://github.com/gatewright/governed-mcp-gateway
cd governed-mcp-gateway
npm install
npm run dev
```

`npm run dev` starts Cloudflare's local runtime (`wrangler dev`) at `http://localhost:8787` with a local KV emulation and the full OAuth flow. On first run it copies `.dev.vars.example` to `.dev.vars`, which holds the demo secrets. Open `http://localhost:8787/` to see the endpoints and the tool list.

> **If `wrangler dev` cannot start on your machine** (for example a locked-down Windows laptop that blocks the `workerd` binary), run `npm run dev:node` instead. Same gateway, same endpoints, but without an OAuth server: `/mcp` accepts the static bearer token `DEV_AGENT_TOKEN` from `.dev.vars` as "one agent with the scopes in `DEV_AGENT_SCOPES`". It exists only for local demos.

### Connect an MCP client

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
```

Choose transport *Streamable HTTP*, URL `http://localhost:8787/mcp`, and connect. The Inspector discovers the OAuth server, registers itself as a client, and opens the consent page. Tick the scopes you want the agent to have (untick one to see a `403` later) and click **Allow**. In Node dev mode there is no OAuth; add a header `Authorization: Bearer dev-agent-token-change-me` in the Inspector's authentication settings instead.

**Claude Desktop** (or any client that supports remote MCP servers): add a custom connector with the URL `http://localhost:8787/mcp` and complete the same consent page. For clients that only speak stdio, use `npx mcp-remote http://localhost:8787/mcp`.

### Walk the loop

1. Call `erp_listOrders` with `{"status": "invoiced"}`. A read: it returns data.
2. Call `erp_createCreditMemo` with `{"body": {"orderId": "SO-1003", "amount": 200, "reason": "2 damaged crates"}}`. A write: nothing happens upstream. You get `status: pending_approval`, an `approvalId` and a preview.
3. Call `erp_listCreditMemos` with `{"orderId": "SO-1003"}`. Still empty.
4. As the approver, in another terminal:
   ```bash
   npm run approvals            # list pending items
   npm run approve -- <id>      # execute it, once
   ```
   (`npm run reject -- <id> "reason"` is the other path.) These use `APPROVER_TOKEN` from `.dev.vars` against `POST /approvals/<id>/approve`.
5. Call `approvals_get` with the id: `status: executed`, with the upstream's `201` and the new memo. `erp_listCreditMemos` now shows it.
6. Export the trail:
   ```bash
   curl -H "Authorization: Bearer dev-approver-token-change-me" http://localhost:8787/audit
   ```
   One JSON object per line: `call`, `propose`, `approve`, `execute`, and any `deny`.

The EDI adapter works the same way: `edi_listTransactions`, `edi_getTransaction` (raw X12 plus a parsed summary), then `edi_acknowledgeTransaction` proposes a 997 that only goes out after approval.

## Point it at your own API

Edit `gateway.config.json`:

```jsonc
{
  "adapters": [
    {
      "name": "netsuite",                                  // tools become netsuite_<operationId>
      "spec": "https://example.com/openapi.json",          // or a file under specs/ listed in src/specs.ts
      "upstream": "https://api.example.com/v1",            // optional: overrides servers[0].url in the spec
      "upstreamHeaders": { "Authorization": "Bearer ${NETSUITE_TOKEN}" },  // ${VAR} comes from Worker secrets
      "scopes": {                                          // operationId -> scope
        "listSalesOrders": "orders:read",
        "createCreditMemo": "credits:propose"
      },
      "defaultScopes": { "read": "netsuite:read", "write": "netsuite:propose" }  // for anything unlisted
    }
  ]
}
```

- A spec given as an `https://` URL is fetched at runtime and cached per isolate. A spec bundled in `specs/` needs one import line in `src/specs.ts`.
- Operations without an `operationId` get one from the method and path.
- Only local `$ref`s (`#/components/schemas/...`) are resolved. Remote refs are out of scope for a reference implementation.
- Upstream credentials live in Worker secrets (`npx wrangler secret put NETSUITE_TOKEN`) and are substituted into `upstreamHeaders`. They never reach the agent.

Restart `npm run dev` and the new tools appear. The scopes you name show up in the OAuth metadata and on the consent page automatically.

## The security model, in plain words

**Who is calling.** Every agent is an OAuth client with its own client id. It gets a token by sending a human to the consent page, where that human chooses which scopes to grant. The token is bound to this gateway and carries exactly those scopes. There are no shared API keys for agents.

**What it may call.** Every tool has one scope. Holding the token is not enough; the token must carry the tool's scope. The gateway lists all tools to every client (so an agent can ask for what it needs), but a call without the scope fails with a `403` and is recorded. Read and write scopes are separate, so an agent can be allowed to look at orders and propose credit memos without being able to change an order.

**What it may change: nothing, directly.** A write tool produces a preview and a queue item. The preview shows the exact HTTP request that would be sent, and where the spec has a `GET` on the same path, the current record and a field-by-field diff. The upstream only sees the write when an approver says so.

**Who approves.** The approve and reject endpoints use a separate bearer token (`APPROVER_TOKEN`), not the agent's OAuth token. An agent can see the status of its own proposals through `approvals_get`, but can neither see other clients' proposals nor approve anything. An item is marked executed before the upstream call is made, so a retried approval cannot execute twice.

**What is recorded.** Every event: tool call, denial, proposal, approval, rejection, execution, with client id, user id, tool, a SHA-256 hash of the arguments, timestamp and outcome. The audit log is append-only and ordered by time. Arguments themselves live on the approval item, not in the log, so the log can be shipped to a less trusted place.

**What this reference does not do**, and what to replace before production:

- The consent page has no login: whoever opens it is `DEMO_USER`. Plug in your identity provider in `src/consent.ts` (the OAuth library documents GitHub, Google and generic OIDC sign-in).
- Cloudflare KV is eventually consistent and has no transactions. The "execute once" guard is a status flag written before the call, which is fine for a human clicking approve, not for two approver systems racing. Use D1 or a Durable Object if you need a hard guarantee.
- No rate limiting, no per-user tenancy, no request signing to the upstream, no secrets rotation. All are straightforward to add behind the same interfaces.
- The mock adapters keep state in the store and reset to seed data when the store is empty. They are demo fixtures, not a simulation of any real product.

## Deploy to Cloudflare Workers (free tier)

```bash
npx wrangler login
npx wrangler kv namespace create OAUTH_KV
npx wrangler kv namespace create GATEWAY_KV
```

Paste the two ids into `wrangler.jsonc`, set `PUBLIC_URL` there to your Worker URL (`https://governed-mcp-gateway.<account>.workers.dev`), then:

```bash
npx wrangler secret put APPROVER_TOKEN     # a long random string
npx wrangler secret put DEMO_USER          # or wire in a real login first
npx wrangler deploy
```

Point your MCP client at `https://<your-worker>/mcp`. The free tier allows 100,000 requests a day and, for KV, 100,000 reads and 1,000 writes a day, which comfortably covers a demo or a pilot. The audit log is one KV write per event; move it to D1 for anything busier.

## Project layout

```
gateway.config.json   adapters, upstreams and the operation -> scope map
specs/                bundled OpenAPI documents (the two mocks)
src/
  index.ts            Worker entry: OAuth provider wrapping the app
  app.ts              Hono routes: /mcp, /approvals, /audit, /tools
  consent.ts          OAuth consent page
  mcp.ts              MCP server (tools/list, tools/call) bound to one principal
  gateway.ts          the engine: scope check, read passthrough, dry-run, approve/reject/execute
  openapi.ts          spec parsing, $ref resolution, JSON Schema and request building
  dryrun.ts           previews and diffs
  approvals.ts        queue
  audit.ts            append-only log
  store.ts            KV / in-memory store
  upstream.ts         real upstreams and the mock:// ones
  mocks/              mock ERP, mock EDI feed, minimal X12 helpers
  dev-node.ts         Node fallback server (no OAuth)
test/                 vitest suite
docs/writeup.md       the pattern, explained
```

## Tests

```bash
npm test          # vitest
npm run typecheck # tsc
```

## Licence

MIT. Copyright (c) 2026 Gatewright.
