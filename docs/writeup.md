# Letting an agent read your EDI feed safely

Every B2B team is being asked the same question this year: can an AI agent watch our EDI feed? Read the 850s as they land, match the 810s to the orders and the 856s, flag exceptions, draft the 997s. The reasoning is easy for a model. What keeps EDI people up at night is one wrong tool call sending a rejection to a trading partner, or acknowledging a purchase order nobody checked.

Most MCP servers you find today are thin wrappers: an API key in an environment variable, one tool per endpoint, nothing between the model and `POST /acknowledgements`. Fine for a weather API. Not fine for a VAN.

This post describes a small pattern that fixes it, and an open-source reference you can run in five minutes: **governed-mcp-gateway**, a TypeScript MCP server that turns any OpenAPI 3.x spec into tools with four controls baked in, a mock X12 feed as the headline sample, on the Cloudflare Workers free tier.

## The pattern

Split every operation into one of two kinds, and treat them completely differently.

**Reads run through.** `GET` operations become ordinary tools: scope check, forward, return. For the EDI sample that means `list_purchase_orders`, `list_invoices`, `list_ship_notices`, `get_transaction` (raw X12 plus a parsed summary) and one exception tool, `find_invoice_mismatches`, which matches an 810's lines against the 850 and the 856.

**Writes never run through.** `POST`, `PUT`, `PATCH` and `DELETE` operations also become tools, but calling one does not call the upstream. Instead the gateway:

1. checks the scope, like a read;
2. builds the exact HTTP request it *would* send;
3. where the spec has a `GET` for the same resource, fetches the current state and computes a diff;
4. stores all of that as a pending item in an approval queue;
5. returns the preview and an id to the agent.

The agent's turn ends there. A human, or a separately authenticated approver system, approves or rejects. On approve, the gateway executes the stored request exactly once and records the result. The agent polls the item's status with a read tool and carries on.

Around both kinds sit two more controls. **Scopes**: a config file maps every operation to a scope string like `edi:read`, `edi:draft` or `edi:send`, and a call without that scope in the token gets a `403` tool error. **Audit**: every call, denial, proposal, approval, rejection and execution is appended to a log with the client id, the tool, a hash of the arguments, the time and the outcome, exportable as JSON Lines.

## Why two writes, and why dry-run plus approval

The EDI sample has exactly two write tools, deliberately split: `draft_997` builds the acknowledgement and stores it; `send_997` hands a stored draft to the partner. Each has its own approval and its own scope. An agent given `edi:read` and `edi:draft` but never `edi:send` can prepare everything while a person presses send. That is how EDI teams already work; the gateway makes it enforceable.

**The preview is the request.** Not a summary the model wrote about what it intends to do. The approver sees the method, the URL, the body, and for `send_997` the exact 997 text, `AK1`, `AK2`, `AK5`, `AK9` and all, that will leave. The thing approved is the thing executed, byte for byte.

**Approval is a different credential.** Agents authenticate with OAuth 2.1 and PKCE, one client each, and that token cannot approve. The approve endpoint takes a separate bearer token held by the ops team, so a prompt-injected agent talked into "approving" its own 997 has no way to do it.

**Mistakes stay inside.** A wrong draft is a row in a queue. A wrong send is a trading-partner incident. Putting the gate between those two is the whole point.

## What it looks like in practice

The reference ships four real-looking interchanges as fixtures: two 850s (one with `:` and `'` separators, detected from the ISA segment), an 856, and an 810 that disagrees with its order. The X12 parser is about 200 hand-written lines, no library.

Connect MCP Inspector or Claude Desktop to `http://localhost:8787/mcp`, grant scopes on the consent page, and ask for the exceptions on invoice INV-90331 (each tool carries its adapter's prefix, so look for `edi_find_invoice_mismatches`, `edi_draft_997` and `edi_send_997`):

```json
{
  "invoiceNumber": "INV-90331",
  "purchaseOrderNumber": "PO-77810",
  "shipNoticeId": "SHIP-55012",
  "ok": false,
  "mismatches": [
    { "sku": "WIDGET-A", "field": "unitPrice", "invoice": 32.5, "purchaseOrder": 31, "note": "invoiced unit price differs from the agreed price" },
    { "sku": "GASKET-9", "field": "qty", "invoice": 180, "purchaseOrder": 200, "shipped": 180, "note": "invoice matches the ship notice, not the order (short shipment)" }
  ]
}
```

Then call `draft_997` for the clean purchase order: `pending_approval`, with a preview. As the approver:

```bash
npm run approve -- <id>
```

The draft exists. Call `send_997`; the preview shows the 997 itself. Approve again, and the interchange is acknowledged. The audit log reads `propose`, `approve`, `execute`, twice. A write the upstream rejects is marked `failed` and never retried.

Pointing it at a real feed is a config change: your VAN or B2B platform's spec URL, the upstream base URL, headers with secrets from the Worker environment, and the operation-to-scope map.

## What it deliberately leaves out

It is a reference, about 1,800 lines, not a product. The consent page has no login (plug in your identity provider). The parser does not validate against implementation guides and knows nothing about EDIFACT or AS2. Cloudflare KV has no transactions, so "execute once" is a status flag written before the call: fine for humans, not for two racing approver systems. All of these sit behind small interfaces.

The point is the shape: reads through, writes proposed, draft and send as separate scopes, approval on a separate credential, everything logged. If the layer between your agent and your EDI feed does not look like that, it is worth asking why.

Code, tests, fixtures and a deploy guide: [github.com/gatewright-hq/governed-mcp-gateway](https://github.com/gatewright-hq/governed-mcp-gateway). MIT licensed. A live instance over the mock data is at [governed-mcp-gateway.team-gatewright.workers.dev](https://governed-mcp-gateway.team-gatewright.workers.dev/); point an MCP client at `https://governed-mcp-gateway.team-gatewright.workers.dev/mcp`. Proposed writes stay pending there, because visitors do not hold the approver credential.

*This post was drafted with AI assistance and checked against the running code.*
