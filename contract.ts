import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const path = z.string().min(1).max(4096);
const server = z.string().min(1).max(200);

export const toolShape = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.any().optional(),
  outputSchema: z.any().optional(),
  annotations: z.any().optional(),
});

/** Host side: reads config files on its own disk, runs MCP servers there. Secrets never leave the host. */
export const hostContract = defineRpcContract({
  scan: {
    input: z.object({ path }).strict(),
    output: z.object({
      servers: z.array(z.object({
        server, file: z.enum(['mcp', 'catalog', 'codex']), transport: z.string(), fingerprint: z.string(), native: z.array(z.enum(['claude', 'codex'])), locks: z.object({ shareable: z.boolean().optional(), strict: z.boolean().optional() }).optional(),
      })),
      error: z.string().optional(),
    }),
    experimental_retryable: true,
  },
  list: {
    input: z.object({ path, server, file: z.enum(['mcp', 'catalog', 'codex']) }).strict(),
    output: z.object({ tools: z.array(toolShape), fingerprint: z.string(), info: z.object({ name: z.string().optional(), title: z.string().optional(), version: z.string().optional(), instructions: z.string().optional(), card: z.any().optional() }).optional() }),
  },
  // С104: a quick read-only look at the machine itself — platform, and for a Mac whether the display sleeps and the
  // login is locked (CoreGraphics through osascript JXA; no application is scripted, no permission is asked).
  probe: {
    input: z.object({}).strict(),
    output: z.object({ platform: z.string(), screen: z.any().optional(), uptimeSec: z.number().optional(), checkedMs: z.number().optional() }),
  },
  call: {
    input: z.object({ path, server, file: z.enum(['mcp', 'catalog', 'codex']), tool: z.string().min(1), arguments: z.record(z.string(), z.any()), maxBytes: z.number().int().positive().max(4_000_000) }).strict(),
    output: z.object({ content: z.array(z.any()), structuredContent: z.any().optional(), isError: z.boolean(), truncated: z.boolean() }),
  },
});

export const rpcContract = defineRpcContract({
  registry: { input: z.null(), output: z.any() },
  refresh: { input: z.object({ source: z.string().max(400).optional() }).strict(), output: z.any() },
  docs: { input: z.object({ source: z.string().max(400) }).strict(), output: z.any() },
});
