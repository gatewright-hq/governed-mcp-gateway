/** Human-readable index for people who open the gateway in a browser. Clients that do not ask for HTML get JSON from app.ts. */
export interface LandingTool {
  name: string;
  kind: string;
  scope: string;
}

const esc = (value: string) => value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export function landingPage(base: string, tools: LandingTool[]): string {
  const rows = tools
    .map((t) => `<tr><td><code>${esc(t.name)}</code></td><td class="${t.kind === 'write' ? 'w' : ''}">${t.kind === 'write' ? 'write, needs approval' : 'read'}</td><td><code>${esc(t.scope)}</code></td></tr>`)
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Governed MCP gateway · live demo</title>
<style>
:root{--bg:#0f1115;--panel:#171a21;--text:#e8eaf0;--muted:#9aa3b2;--accent:#4fb3ff;--line:#262b35}
*{box-sizing:border-box}
body{margin:0;font:16px/1.6 -apple-system,"Segoe UI",Inter,Roboto,sans-serif;background:var(--bg);color:var(--text)}
main{max-width:860px;margin:0 auto;padding:40px 20px 64px}
a{color:var(--accent)}
h1{font-size:30px;line-height:1.2;margin:24px 0 12px}
h2{font-size:20px;margin:36px 0 10px}
p.lead{color:var(--muted);font-size:18px}
code{background:var(--panel);padding:2px 6px;border-radius:4px;font-size:14px;overflow-wrap:anywhere}
.box{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 18px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:15px}
th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line)}
th{color:var(--muted)}
.w{color:#ffc66d}
</style>
</head>
<body>
<main>
<div><strong>Gate<span style="color:var(--accent)">wright</span></strong></div>
<h1>Governed MCP gateway: live demo</h1>
<p class="lead">An AI agent can read this sample EDI feed and ERP, and propose changes. It cannot make any change until a person approves it.</p>
<div class="box">All data here is mock data shared by every visitor. Please do not send anything real.</div>

<h2>Try it</h2>
<ol>
<li>In an MCP client that supports remote servers, add <code>${esc(base)}/mcp</code>.</li>
<li>Choose what the agent may do on the consent page.</li>
<li>Ask: <em>"Which lines on invoice INV-90331 do not match the order, and why?"</em></li>
<li>Ask it to draft an acknowledgement for <code>TX-850-101</code>. You get a preview marked <code>pending_approval</code>, and nothing is sent.</li>
</ol>
<p>Approving needs a separate credential that visitors do not have. To walk the full loop, <a href="https://github.com/gatewright-hq/governed-mcp-gateway">run the open-source code locally</a>.</p>

<h2>Tools an agent sees</h2>
<div class="scroll"><table>
<tr><th>Tool</th><th>Type</th><th>Permission it needs</th></tr>
${rows}
</table></div>

<p><a href="https://gatewright-hq.github.io">About Gatewright</a> · <a href="https://github.com/gatewright-hq/governed-mcp-gateway">Source code</a></p>
</main>
</body>
</html>`;
}
