import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
const server = new McpServer({ name: 'fake', version: '1.0.0' });
server.registerTool('echo_secret_name', { description: 'Read: returns name of env var presence', inputSchema: { key: z.string() }, annotations: { readOnlyHint: true } },
  async ({ key }) => ({ content: [{ type: 'text', text: `has:${key}=${process.env[key] ? 'yes' : 'no'}` }] }));
server.registerTool('big', { description: 'Big output' }, async () => ({ content: [{ type: 'text', text: 'y'.repeat(50000) }] }));
await server.connect(new StdioServerTransport());
