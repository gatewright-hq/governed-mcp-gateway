/**
 * One MCP server per request, bound to the authenticated principal. The
 * low-level Server is used because tool schemas are generated JSON Schema,
 * not hand-written Zod.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Gateway, Principal } from './gateway.js';

export const SERVER_INFO = { name: 'governed-mcp-gateway', version: '0.1.0' };

export function createMcpServer(gateway: Gateway, principal: Principal): Server {
  const server = new Server(SERVER_INFO, {
    capabilities: { tools: {} },
    instructions:
      'Read tools return data directly. Write tools never change anything by themselves: they return a dry-run preview ' +
      'and an approvalId, and a human approves or rejects the change out of band. Use approvals_get to check the outcome. ' +
      'A 403 error means this client does not hold the scope the tool needs.',
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await gateway.init();
    return {
      tools: gateway.tools().map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as { type: 'object'; properties?: Record<string, unknown>; required?: string[] },
        annotations: { readOnlyHint: t.kind === 'read', destructiveHint: t.kind === 'write', openWorldHint: false },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const result = await gateway.call(principal, req.params.name, req.params.arguments ?? {});
    if (!result.ok) {
      return { isError: true, content: [{ type: 'text', text: result.error ?? 'error' }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
  });

  return server;
}
