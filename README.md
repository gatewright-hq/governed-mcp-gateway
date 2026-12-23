# governed-mcp-gateway

Let an AI agent read your client's EDI feed, match invoices to orders, and draft acknowledgements, **without being able to send anything by itself**. The same gateway turns any OpenAPI 3.x spec, an ERP, a CRM or a B2B platform's API, into governed MCP tools.

Every operation in a spec becomes a tool. Reads run straight through. Writes never do: they come back as a dry-run preview, land in an approval queue, and only execute once a human (or a separately authenticated approver system) approves them. Every call, denial, approval and execution is written to an append-only audit log. Agents authenticate with OAuth 2.1 and PKCE, one client per agent, with per-tool scopes.

It runs on the Cloudflare Workers free tier, or on plain Node for a local demo. Two sample adapters are included so the whole thing works end to end with no credentials and no network:

- **A mock X12 EDI feed** (the headline). Inbound 850 purchase orders, 810 invoices and 856 ship notices from trading partners, parsed by a small hand-written X12 parser that detects separators from the ISA envelope. Read tools for each document type, a three-way match tool that finds invoice exceptions against the order and the ship notice, and two write tools, `draft_997` and `send_997`, that only act once approved. Four real-looking interchanges ship as fixtures.
- **A mock ERP** (orders, credit memos) showing the same controls on a plain REST API.

This is a reference implementation, kept deliberately small (about 1,800 lines of TypeScript) so it can be read in an afternoon and adapted to a real system in days. MIT licensed, by [Gatewright](https://github.com/gatewright-hq).

## Live demo

The gateway runs at [https://governed-mcp-gateway.team-gatewright.workers.dev](https://governed-mcp-gateway.team-gatewright.workers.dev/). Connect an MCP client that supports remote servers to `https://governed-mcp-gateway.team-gatewright.workers.dev/mcp` (Streamable HTTP), register through OAuth, and pick scopes on the consent page. Untick `edi:send` to see a `403`.

All data behind it is mock data, shared by everyone who connects, so do not send anything real. Your proposed writes stay `pending_approval`: approving needs a credential that visitors do not have. To walk the whole loop including approval, run it locally as described below.

## What you get

| Control | What it does |
|---|---|
| **Spec to tools** | Load an OpenAPI 3.x document (YAML or JSON). Each operation becomes an MCP tool with a generated JSON Schema. `GET` operations are read tools; everything else is a write tool. |
| **Scopes** | `gateway.config.json` maps each operation to a scope string such as `orders:read` or `credits:propose`. A call without the scope gets a `403 insufficient_scope` tool error and an audit entry. |
| **Dry-run on every write** | Write tools never call the upstream with the write. They return a preview (method, URL, body, the resource's current state and a field-level diff where the spec has a matching `GET`) and queue an approval item. |
| **Approval queue** | Pending writes live in Cloudflare KV (in memory for local dev). `approve` and `reject` endpoints are protected by a separate credential, so an agent can never approve its own change. An approved item executes the upstream call exactly once and records the result. |
| **Audit log** | Append-only: who (OAuth client id), what (tool, SHA-256 of the arguments), when, outcome and a reference. Exportable as JSON Lines from `/audit`. |
| **OAuth 2.1 + PKCE** | Cloudflare's `workers-oauth-provider`. Agents register dynamically (RFC 7591), one client per agent; tokens carry exactly the scopes granted on the consent page. |
| **Sample adapters** | Mock X12 EDI feed (850, 810, 856, 997, invoice matching, draft and send 997) and mock ERP (orders, credit memos), with state in the same store, so an approved write is visible to the next read. |
| **Tests** | `npm test` runs vitest against the real MCP protocol (in-memory transport and Streamable HTTP) covering scope denial, dry-run, approval execution, rejection, failure handling, audit entries, the X12 parser and the full EDI loop. |

## 5-minute local quickstart

Requirements: Node 20 or newer.

```bash
git clone https://github.com/gatewright-hq/governed-mcp-gateway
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

### Walk the loop: the EDI feed

1. Call `edi_list_transactions`. Four inbound interchanges from two trading partners: two 850s, an 856 and an 810. The Contoso 850 uses `:` and `'` as separators; the parser picks that up from the ISA segment.
2. Call `edi_find_invoice_mismatches` with `{"invoiceNumber": "INV-90331"}`. The invoice is matched line by line against purchase order PO-77810 and ship notice SHIP-55012: one unit price differs from the order, and one quantity matches the ship notice but not the order (a short shipment). All reads: data comes straight back.
3. Call `edi_draft_997` with `{"body": {"transactionId": "TX-850-101", "status": "A", "note": "PO checks out"}}`. A write: nothing happens upstream. You get `status: pending_approval`, an `approvalId` and a preview of the draft.
4. As the approver, in another terminal:
   ```bash
   npm run approvals            # list pending items
   npm run approve -- <id>      # execute it, once
   ```
   (`npm run reject -- <id> "reason"` is the other path.) These use `APPROVER_TOKEN` from `.dev.vars` against `POST /approvals/<id>/approve`. The draft now exists, with the full 997 text, but nothing has gone to the partner.
5. Call `edi_send_997` with `{"acknowledgementId": "ACK-997-5001"}`. Another write, another approval. The preview shows the exact 997 that would go out. Approve it, and the interchange is marked acknowledged.
6. Export the trail:
   ```bash
   curl -H "Authorization: Bearer dev-approver-token-change-me" http://localhost:8787/audit
   ```
   One JSON object per line: `call`, `propose`, `approve`, `execute`, and any `deny`.

Untick `edi:send` on the consent page (or set `DEV_AGENT_SCOPES=edi:read,edi:draft,approvals:read` in Node mode) to get an agent that can read and draft but never send: `edi_send_997` then fails with a `403` and an audit entry.

The ERP adapter works the same way: `erp_listOrders`, then `erp_createCreditMemo` proposes a memo that only exists after approval.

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
- The mock adapters keep state in the store and reset to seed data when the store is empty. They are demo fixtures, not a simulation of any real product. The X12 parser handles ISA/GS/ST envelopes, configurable separators and the segments the demo needs; it is not a validating parser and knows nothing about EDIFACT, AS2 or VAN delivery. `send_997` in the mock marks the document sent; a real adapter would hand it to your AS2 or VAN connector.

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
fixtures/edi/         four sample X12 interchanges (850, 856, 810, 850 with ':' separators)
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
  mocks/x12.ts        hand-written X12 parser: separators, envelopes, 850/810/856/997 summaries, 997 builder
  mocks/reconcile.ts  three-way invoice match (810 vs 850 vs 856)
  mocks/edi.ts        mock EDI feed
  mocks/erp.ts        mock ERP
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
