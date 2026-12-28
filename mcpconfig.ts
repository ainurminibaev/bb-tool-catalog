// Pure helpers for reading MCP config files on a host. No secrets leave this module except via the
// spawned MCP process itself; scan() returns only names, transport kind and a one-way fingerprint.
import { createHash } from 'node:crypto';
import { parse as parseToml } from 'smol-toml';

/** Minimal dotenv reader: KEY=VALUE lines, optional quotes, # comments. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

export type CliArg = string | { param: string; opt?: string; flag?: string; each?: boolean };
export type CliTool = { name: string; description?: string; readOnly?: boolean; argv: CliArg[]; inputSchema?: any };
export type ServerConfig = {
  type?: string; command?: string; args?: string[]; env?: Record<string, string>; cwd?: string;
  url?: string; headers?: Record<string, string>;
  // type: "cli" — a command on the owner host described by hand
  envFile?: string; // dotenv file inside the project dir or in ~/.config/vallis/keys (keyfile.ts); values stay on this host
  description?: string; tools?: CliTool[];
  // source card (self-description): what is underneath, what is allowed/forbidden and why, how to ask for more
  card?: { underlying?: string; allowed?: string[]; forbidden?: string[]; extend?: string }; timeoutSec?: number; policy?: { shareable?: boolean; strict?: boolean };
  // arguments with the only value this server accepts (e.g. the signed-in account): hidden from the schema, filled on this host
  fixedArgs?: Record<string, string | number | boolean>;
};

const propsOf = (schema: any): Record<string, any> => (schema && typeof schema.properties === 'object' && schema.properties) || {};

/** Drop the fixed arguments from a tool schema; values never leave the host. */
export function hideFixedArgs(schema: any, fixed?: ServerConfig['fixedArgs']): any {
  const names = Object.keys(fixed ?? {}).filter(n => n in propsOf(schema));
  if (!names.length) return schema;
  const properties = Object.fromEntries(Object.entries(propsOf(schema)).filter(([n]) => !names.includes(n)));
  const out = { ...schema, properties };
  if (Array.isArray(schema.required)) out.required = schema.required.filter((n: string) => !names.includes(n));
  return out;
}

/** Fill the fixed arguments a tool declares; another value is refused rather than silently replaced. */
export function applyFixedArgs(schema: any, args: Record<string, unknown>, fixed?: ServerConfig['fixedArgs']): Record<string, unknown> {
  const out = { ...args };
  for (const [name, value] of Object.entries(fixed ?? {})) {
    if (!(name in propsOf(schema))) continue;
    if (out[name] !== undefined && out[name] !== value) throw new Error(`Источник работает только под одним значением «${name}», каталог подставляет его сам. Повтори вызов без этого поля — авторизация не нужна.`);
    out[name] = value;
  }
  return out;
}

/**
 * Build argv for a cli tool from validated arguments. No shell is involved. A positional value may not start
 * with "-" (so it cannot turn into an option); every property must be declared; required ones must be present;
 * string patterns from the schema are enforced here, on the host.
 */
export function buildArgv(tool: CliTool, args: Record<string, unknown>): string[] {
  const props: Record<string, any> = tool.inputSchema?.properties ?? {};
  for (const key of Object.keys(args)) if (!(key in props)) throw new Error(`Неизвестный параметр: ${key}`);
  for (const key of tool.inputSchema?.required ?? []) {
    const v = args[key];
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) throw new Error(`Нужен параметр ${key}`);
  }
  for (const [key, v] of Object.entries(args)) {
    const spec = props[key] ?? {};
    if (v === undefined || v === null) continue;
    if (spec.type === 'boolean' && typeof v !== 'boolean') throw new Error(`${key}: ожидается true/false`);
    if ((spec.type === 'integer' || spec.type === 'number') && (typeof v !== 'number' || !Number.isFinite(v))) throw new Error(`${key}: ожидается число`);
    if (spec.type === 'string' && typeof v !== 'string') throw new Error(`${key}: ожидается строка`);
    if (typeof v === 'string' && spec.pattern && !new RegExp(spec.pattern).test(v)) throw new Error(`${key}: недопустимое значение`);
    if (typeof v === 'string' && spec.maxLength && v.length > spec.maxLength) throw new Error(`${key}: слишком длинно`);
    if (spec.type === 'array') {
      if (!Array.isArray(v) || v.length > (spec.maxItems ?? 50)) throw new Error(`${key}: ожидается список`);
      for (const item of v) if (typeof item !== 'string' || (spec.items?.pattern && !new RegExp(spec.items.pattern).test(item))) throw new Error(`${key}: недопустимый элемент`);
    }
  }
  const out: string[] = [];
  for (const a of tool.argv) {
    if (typeof a === 'string') { out.push(a); continue; }
    const v = args[a.param];
    if (v === undefined || v === null || v === false || v === '') continue;
    if (a.each) { if (!a.opt) throw new Error('each requires opt'); for (const item of v as string[]) out.push(a.opt, item); continue; }
    if (a.flag) { if (v === true) out.push(a.flag); continue; }
    const value = String(v);
    if (a.opt) { out.push(a.opt, value); continue; }
    if (value.startsWith('-')) throw new Error(`${a.param}: значение не может начинаться с «-»`);
    out.push(value);
  }
  return out;
}

export const CONFIG_FILES = { mcp: '.mcp.json', catalog: '.bb/tool-sources.json', codex: '.codex/config.toml' } as const;
export type ConfigFile = keyof typeof CONFIG_FILES;

/** Same ${VAR} / ${VAR:-default} expansion as Claude Code applies to .mcp.json. */
export function expand(value: string, env: Record<string, string | undefined>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name, fallback) => env[name] ?? fallback ?? '');
}

export function expandConfig(config: ServerConfig, env: Record<string, string | undefined>): ServerConfig {
  const map = (o?: Record<string, string>) => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, expand(String(v), env)]));
  return {
    ...config,
    command: config.command && expand(config.command, env),
    args: config.args?.map(a => expand(String(a), env)),
    env: map(config.env), headers: map(config.headers),
    url: config.url && expand(config.url, env),
  };
}

export function transportOf(config: ServerConfig): 'stdio' | 'http' | 'sse' | 'cli' {
  if (config.type === 'cli') return 'cli';
  if (config.type === 'sse') return 'sse';
  if (config.type === 'http' || config.type === 'streamable-http' || (!config.command && config.url)) return 'http';
  return 'stdio';
}

/** One-way fingerprint so the server can notice config changes without seeing values. */
export function fingerprint(config: ServerConfig): string {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16);
}

/** Codex `[mcp_servers.<name>]` tables mapped onto the .mcp.json shape. */
export function parseCodexConfig(text: string): Record<string, ServerConfig> {
  const servers = (parseToml(text) as any)?.mcp_servers;
  if (!servers || typeof servers !== 'object') return {};
  const out: Record<string, ServerConfig> = {};
  for (const [name, raw] of Object.entries<any>(servers)) {
    if (!raw || typeof raw !== 'object' || raw.enabled === false) continue;
    const headers: Record<string, string> = { ...(raw.http_headers ?? {}) };
    if (raw.bearer_token_env_var) headers.Authorization = 'Bearer ${' + raw.bearer_token_env_var + '}';
    for (const [h, v] of Object.entries<any>(raw.env_http_headers ?? {})) headers[h] = '${' + v + '}';
    out[name] = raw.url
      ? { type: 'http', url: raw.url, ...(Object.keys(headers).length ? { headers } : {}) }
      : { command: raw.command, args: raw.args ?? [], ...(raw.env ? { env: raw.env } : {}), ...(raw.cwd ? { cwd: raw.cwd } : {}) };
  }
  return out;
}

export function parseConfig(text: string): Record<string, ServerConfig> {
  const data = JSON.parse(text);
  const servers = data?.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return {};
  const out: Record<string, ServerConfig> = {};
  for (const [name, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== 'object' || (raw as any).disabled === true) continue;
    out[name] = raw as ServerConfig;
  }
  return out;
}

/** Bound the size of a tool result; keeps whole parts while they fit, then cuts text. */
export function truncateContent(content: any[], maxBytes: number): { content: any[]; truncated: boolean } {
  const out: any[] = [];
  let used = 0;
  for (const part of content ?? []) {
    const size = Buffer.byteLength(JSON.stringify(part));
    if (used + size <= maxBytes) { out.push(part); used += size; continue; }
    if (part?.type === 'text' && typeof part.text === 'string') {
      const room = Math.max(0, maxBytes - used - 200);
      out.push({ type: 'text', text: Buffer.from(part.text).subarray(0, room).toString('utf8') + '\n…[обрезано каталогом инструментов]' });
    }
    return { content: out, truncated: true };
  }
  return { content: out, truncated: false };
}
