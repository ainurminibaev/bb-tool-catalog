import { z } from 'zod';
import type { Caller } from './policy.js';

export const platformSource = 'bb/personal-assistant';
export const platformRef = (name: string) => `${platformSource}.${name}`;
export const platformToolName = (ref: string) => /^bb\/personal-assistant\.([A-Za-z0-9_-]{1,128})$/.exec(ref.trim())?.[1];
const catalogOnly = 'Инструменты платформы вызываются только нативным tool_call агента; CLI и Code Mode не подтверждают автора хода.';
const schema = z.record(z.string(), z.unknown());
const listSchema = z.array(z.object({ name: z.string(), description: z.string(), inputSchema: schema }));

/** Only native tool callbacks can delegate their BB-provided thread, never the CLI, Code Mode or model arguments. */
export function platformTools(plugins: { callRpc: (request: any) => Promise<any> }) {
  const call = (method: string, input: unknown, outputSchema: z.ZodType) =>
    plugins.callRpc({ pluginId: 'personal-assistant', method, input, outputSchema });
  return {
    async list(caller: Caller): Promise<z.infer<typeof listSchema>> {
      if (caller.via !== 'agent' || !caller.threadId) return [];
      try { return listSchema.parse(await call('listLiveTools', { threadId: caller.threadId }, listSchema)); }
      catch { return []; } // Older platform, missing or temporarily unavailable; normal catalog still works.
    },
    async invoke(caller: Caller, name: string, args: Record<string, unknown>): Promise<string> {
      if (caller.via !== 'agent' || !caller.threadId) throw new Error(catalogOnly);
      return z.string().parse(await call('callLiveTool', { threadId: caller.threadId, name, arguments: args }, z.string()));
    },
  };
}
