import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { readFile, access as fsAccess } from 'node:fs/promises';
import { constants as fsConst } from 'node:fs';
import { execFile } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { hide, readEnvFile } from './keyfile.js';
import { hostContract } from './contract.js';
import { parseIoregLock, parseMacScreen } from './machines.js';
import { CONFIG_FILES, ConfigFile, ServerConfig, applyFixedArgs, buildArgv, expandConfig, parseDotenv, fingerprint, parseCodexConfig, hideFixedArgs, parseConfig, transportOf, truncateContent } from './mcpconfig.js';

const IDLE_MS = 180_000;
type Pooled = { client: Client; fp: string; schemas?: Map<string, any>; timer?: NodeJS.Timeout; stderr: string[]; values: string[]; busy: number };
const pool = new Map<string, Promise<Pooled>>();

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('BB_')) env[k] = v;
  return env;
}

async function readServers(dir: string, file: ConfigFile) {
  if (!isAbsolute(dir)) throw new Error('An absolute project path is required');
  try { const text = await readFile(join(dir, CONFIG_FILES[file]), 'utf8'); return file === 'codex' ? parseCodexConfig(text) : parseConfig(text); }
  catch (error: any) { if (error?.code === 'ENOENT') return {}; throw error; }
}

async function serverConfig(dir: string, file: ConfigFile, server: string): Promise<ServerConfig> {
  const config = (await readServers(dir, file))[server];
  if (!config) throw new Error(`MCP server "${server}" is not configured in ${CONFIG_FILES[file]} at this host`);
  return config;
}

type FileEnv = { env: Record<string, string>; values: string[] };

async function envFor(dir: string, raw: ServerConfig): Promise<FileEnv> {
  const env = childEnv();
  if (!raw.envFile) return { env, values: [] };
  const { text, outside } = await readEnvFile(dir, raw.envFile);
  const named = parseDotenv(text);
  // The arguments of a process are seen by everyone on the machine: a key of the keys folder goes by the environment alone.
  if (outside) for (const word of [raw.command, ...(raw.args ?? [])])
    for (const name of Object.keys(named)) if (new RegExp(`\\$\\{${name}(?:[:}-])`).test(String(word ?? '')))
      throw new Error(`Значение ${name} из файла ключа нельзя передать аргументом: задайте его в env или headers`);
  return { env: { ...env, ...named }, values: Object.values(named) };
}

async function connect(dir: string, raw: ServerConfig): Promise<Pooled> {
  const { env, values } = await envFor(dir, raw);
  const config = expandConfig(raw, env);
  const client = new Client({ name: 'bb-tool-catalog', version: '0.1.0' });
  const stderr: string[] = [];
  try {
  const kind = transportOf(config);
  if (kind === 'stdio') {
    if (!config.command) throw new Error('stdio MCP server has no command');
    const transport = new StdioClientTransport({ command: config.command, args: config.args ?? [], env: { ...env, ...(config.env ?? {}) }, cwd: config.cwd ?? dir, stderr: 'pipe' });
    transport.stderr?.on('data', (chunk: Buffer) => { stderr.push(chunk.toString()); if (stderr.length > 20) stderr.shift(); });
    await client.connect(transport);
  } else {
    const url = new URL(config.url!);
    const requestInit = { headers: config.headers ?? {} };
    await client.connect(kind === 'sse' ? new SSEClientTransport(url, { requestInit }) : new StreamableHTTPClientTransport(url, { requestInit }));
  }
  } catch (error) { client.close().catch(() => {}); throw describeError(error, { stderr: [], values }); }
  return { client, fp: fingerprint(raw), stderr, values, busy: 0 };
}

async function acquire(dir: string, file: ConfigFile, server: string) {
  const raw = await serverConfig(dir, file, server);
  const fp = fingerprint(raw);
  const key = `${dir}\0${file}\0${server}`;
  let entry = pool.get(key);
  if (entry) {
    const current = await entry.catch(() => null);
    if (!current || current.fp !== fp) { pool.delete(key); current?.client.close().catch(() => {}); entry = undefined; }
  }
  if (!entry) {
    entry = connect(dir, raw);
    pool.set(key, entry);
    entry.catch(() => pool.delete(key));
  }
  const pooled = await entry;
  if (pooled.timer) clearTimeout(pooled.timer);
  pooled.busy++;
  const release = (failed: boolean) => {
    pooled.busy--;
    if (failed) { pool.delete(key); pooled.client.close().catch(() => {}); return; }
    if (pooled.busy === 0) pooled.timer = setTimeout(() => { pool.delete(key); pooled.client.close().catch(() => {}); }, IDLE_MS);
  };
  return { pooled, release };
}

/** Tool input schemas of a live connection (listed once per connection). */
async function schemasOf(pooled: Pooled): Promise<Map<string, any>> {
  if (pooled.schemas) return pooled.schemas;
  const map = new Map<string, any>();
  let cursor: string | undefined;
  do {
    const page = await pooled.client.listTools(cursor ? { cursor } : {});
    for (const t of page.tools) map.set(t.name, t.inputSchema);
    cursor = page.nextCursor;
  } while (cursor && map.size < 2000);
  return pooled.schemas = map;
}

function describeError(error: unknown, pooled?: Pick<Pooled, 'stderr' | 'values'>) {
  const tail = pooled?.stderr.join('').split('\n').filter(Boolean).slice(-3).join(' | ');
  const message = error instanceof Error ? error.message : String(error);
  return new Error(hide(tail ? `${message} (stderr: ${tail})` : message, pooled?.values ?? []).slice(0, message.length + 620));
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async probe() {
      const started = Date.now();
      const os = await import('node:os');
      const run = (file: string, args: string[]) => new Promise<string>(resolve =>
        execFile(file, args, { timeout: 3000, maxBuffer: 1 << 20, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }, (e, out) => resolve(e ? '' : String(out))));
      let screen: any = null;
      if (process.platform === 'darwin') {
        const jxa = "ObjC.import('CoreGraphics');var s={};try{s=ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary()))||{}}catch(e){}"
          + "('kCGSSessionUserNameKey' in s)?JSON.stringify({asleep:!!$.CGDisplayIsAsleep($.CGMainDisplayID()),locked:!!s.CGSSessionScreenIsLocked,user:s.kCGSSessionOnConsoleKey!==false}):'null'";
        screen = parseMacScreen(await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa]));
        if (!screen) { const locked = parseIoregLock(await run('/usr/sbin/ioreg', ['-n', 'Root', '-d1'])); screen = locked === undefined ? undefined : { locked }; }
      }
      return { platform: process.platform, ...(screen === undefined ? {} : { screen }), uptimeSec: Math.round(os.uptime()), checkedMs: Date.now() - started };
    },
    async scan({ path }) {
      // One entry per server name. The config used for calls: the catalog file (explicit override), else .mcp.json, else Codex.
      // `native` tells which engines already load it in this project by themselves.
      const byName = new Map<string, any>();
      const errors: string[] = [];
      for (const file of ['catalog', 'mcp', 'codex'] as ConfigFile[]) {
        try {
          for (const [server, config] of Object.entries(await readServers(path, file))) {
            const entry: any = byName.get(server) ?? { server, file, transport: transportOf(config), fingerprint: fingerprint(config), native: [] };
            if (config.type === 'cli' && config.policy) entry.locks = { shareable: config.policy.shareable, strict: config.policy.strict };
            if (file === 'mcp') entry.native.push('claude');
            if (file === 'codex') entry.native.push('codex');
            byName.set(server, entry);
          }
        } catch (error) { errors.push(`${CONFIG_FILES[file]}: ${error instanceof Error ? error.message : String(error)}`); }
      }
      const servers = [...byName.values()];
      return errors.length ? { servers, error: errors.join('; ') } : { servers };
    },
    async list({ path, server, file }) {
      const raw = await serverConfig(path, file, server);
      if (raw.type === 'cli') {
        const cfg = expandConfig(raw, (await envFor(path, raw)).env);
        if (!cfg.command) throw new Error('cli source has no command');
        await fsAccess(cfg.command, fsConst.X_OK).catch(() => { throw new Error(`Команда недоступна на этой машине: ${cfg.command}`); });
        const tools = (raw.tools ?? []).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema ?? { type: 'object', properties: {} }, annotations: { readOnlyHint: t.readOnly === true, destructiveHint: t.readOnly !== true } }));
        return { tools, fingerprint: fingerprint(raw), info: { name: server, instructions: raw.description, card: raw.card } };
      }
      const { pooled, release } = await acquire(path, file, server);
      try {
        const tools: any[] = [];
        let cursor: string | undefined;
        do {
          const page = await pooled.client.listTools(cursor ? { cursor } : {});
          for (const t of page.tools) tools.push({ name: t.name, description: t.description, inputSchema: hideFixedArgs(t.inputSchema, raw.fixedArgs), outputSchema: (t as any).outputSchema, annotations: t.annotations });
          cursor = page.nextCursor;
        } while (cursor && tools.length < 2000);
        release(false);
        const v: any = pooled.client.getServerVersion() ?? {};
        const instructions = pooled.client.getInstructions();
        return { tools, fingerprint: pooled.fp, info: { name: v.name, title: v.title, version: v.version, instructions: raw.description ? String(raw.description).slice(0, 4000) : instructions ? String(instructions).slice(0, 4000) : undefined, card: raw.card } };
      } catch (error) { release(true); throw describeError(error, pooled); }
    },
    async call({ path, server, file, tool, arguments: args, maxBytes }) {
      const raw = await serverConfig(path, file, server);
      if (raw.type === 'cli') {
        const { env, values } = await envFor(path, raw);
        const cfg = expandConfig(raw, env);
        const def = (raw.tools ?? []).find(t => t.name === tool);
        if (!def || !cfg.command) throw new Error(`Нет инструмента ${tool}`);
        const argv = buildArgv(def, args);
        const runEnv = { ...env, ...(cfg.env ?? {}) };
        const timeout = Math.min(Math.max(raw.timeoutSec ?? 110, 5), 115) * 1000;
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
          execFile(cfg.command!, argv, { cwd: cfg.cwd ?? path, env: runEnv, timeout, maxBuffer: 8 * 1024 * 1024 }, (error: any, stdout, stderr) => {
            resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          });
        });
        const text = hide(result.code === 0 ? (result.stdout || '(пустой вывод)') : `Код выхода ${result.code}.\n${result.stderr.slice(-2000)}\n${result.stdout.slice(-2000)}`.trim(), values);
        const { content, truncated } = truncateContent([{ type: 'text', text }], maxBytes);
        return { content, isError: result.code !== 0, truncated };
      }
      const { pooled, release } = await acquire(path, file, server);
      try {
        let callArgs = args;
        if (raw.fixedArgs) {
          const schema = (await schemasOf(pooled)).get(tool);
          // A refused argument is the caller's mistake: the connection stays in the pool.
          try { callArgs = applyFixedArgs(schema, args, raw.fixedArgs); }
          catch (error: any) { release(false); return { content: [{ type: 'text', text: error.message }], isError: true, truncated: false }; }
        }
        const result: any = await pooled.client.callTool({ name: tool, arguments: callArgs }, undefined, { timeout: 110_000 });
        release(false);
        const { content, truncated } = truncateContent(result.content ?? [], maxBytes);
        const structured = result.structuredContent && Buffer.byteLength(JSON.stringify(result.structuredContent)) <= maxBytes / 2 ? result.structuredContent : undefined;
        return { content, structuredContent: structured, isError: !!result.isError, truncated };
      } catch (error) { release(true); throw describeError(error, pooled); }
    },
  },
});
