# Let the agent propose, let a human approve: a governed MCP gateway for ERPs and EDI

*Draft for dev.to. Repo: [LINK-TO-REPO]*

Every team that puts an AI agent in front of a business system hits the same wall. The model can reason about an order, a credit memo or an EDI invoice just fine. What it cannot do safely is touch the system that holds them. One wrong tool call writes to production, and the integration either dies in review or ships without controls.

Most MCP servers today are thin wrappers: an API key in an environment variable, one tool per endpoint, nothing between the model and `POST /credit-memos`. Fine for a weather API. Not fine for NetSuite.

This post describes a small pattern that fixes it, and an open-source reference implementation you can run in five minutes: **governed-mcp-gateway**, a TypeScript MCP server that turns any OpenAPI 3.x spec into tools with four controls baked in. It runs on the Cloudflare Workers free tier.

## The pattern

Split every operation into one of two kinds, and treat them completely differently.

**Reads run through.** `GET` operations become ordinary tools. The agent calls them, the gateway checks the token's scope, forwards the request, and returns the result. Nothing clever.

**Writes never run through.** `POST`, `PUT`, `PATCH` and `DELETE` operations also become tools, but calling one does not call the upstream. Instead the gateway:

1. checks the scope, like a read;
2. builds the exact HTTP request it *would* send;
3. where the spec has a `GET` on the same path, fetches the current record and computes a field-level diff;
4. stores all of that as a pending item in an approval queue;
5. returns the preview and an id to the agent.

The agent's turn ends there. A human, or a separately authenticated approver system, looks at the queue, sees "change order SO-1002 status from `open` to `cancelled`", and clicks approve or reject. On approve, the gateway executes the stored request exactly once and records the result. The agent can poll the item's status with a read tool and carry on.

Around both kinds sit two more controls. **Scopes**: a config file maps every operation to a scope string like `orders:read` or `credits:propose`, and a call without that scope in the token gets a `403` tool error. **Audit**: every call, denial, proposal, approval, rejection and execution is appended to a log with the client id, the tool, a hash of the arguments, the time and the outcome, exportable as JSON Lines.

Authentication is OAuth 2.1 with PKCE, one client per agent, so "who" in the audit log is a real identity, not a shared key.

## Why dry-run plus approval, specifically

Three reasons this shape works where "just add a confirmation prompt" does not.

**The preview is the request.** Not a summary the model wrote about what it intends to do. The approver sees the method, the URL, the body, and the before/after on the real record. The thing approved is the thing executed, byte for byte.

**Approval is a different credential.** The agent's OAuth token cannot approve. The approve endpoint takes a separate bearer token, held by the client's ops team. So even a prompt-injected agent that has been talked into "approving" its own write has no way to do it. Separation of duties is an old idea; it maps onto agents perfectly.

**It fits how ERP and EDI teams already work.** Nobody posts a credit memo or sends a 997 to a trading partner without someone signing off. The approval queue is the workflow those teams already have, made explicit, with the agent as a diligent junior who drafts everything and signs nothing.

## What it looks like in practice

The reference ships with two mock upstreams so you can see the loop without credentials. A mock ERP with orders and credit memos, and a mock X12 EDI feed with 850 purchase orders and 810 invoices, where the one write is "send a 997".

Connect MCP Inspector or Claude Desktop to `http://localhost:8787/mcp`, grant scopes on the consent page, and call `erp_createCreditMemo`:

```json
{
  "status": "pending_approval",
  "approvalId": "95a5bb596f744529a4b6",
  "message": "Dry run only. Nothing was written. A human must approve this change before it executes.",
  "preview": {
    "kind": "create",
    "request": { "method": "POST", "url": "http://mock.erp/credit-memos", "body": { "orderId": "SO-1003", "amount": 200 } },
    "proposed": { "orderId": "SO-1003", "amount": 200, "reason": "2 damaged crates" }
  }
}
```

Then, as the approver:

```bash
npm run approve -- 95a5bb596f744529a4b6
```

The memo exists. The audit log reads `propose`, `approve`, `execute`. If the upstream rejects the write, the item is marked `failed` with the response, and never retried.

Pointing it at a real API is a config change: spec URL, upstream base URL, headers with secrets from the Worker environment, and the operation-to-scope map.

## What it deliberately leaves out

It is a reference, about 1,500 lines, not a product. The consent page has no login (plug in your identity provider). Cloudflare KV has no transactions, so "execute once" is a status flag written before the call, which is fine for humans and not for two racing approver systems. There is no rate limiting or tenancy. All of these sit behind small interfaces and are the first things to add for a real deployment.

The point is the shape: reads through, writes proposed, approval on a separate credential, everything logged. If the integration layer under your agent does not look like that, it is worth asking why.

Code, tests and a deploy guide: [LINK-TO-REPO]. MIT licensed.
