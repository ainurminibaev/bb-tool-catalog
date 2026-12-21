import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { hostContract, rpcContract } from './contract.js';
import { runCode, toValue } from './codemode.js';
import { platformRef, platformSource, platformToolName, platformTools } from './platform-tools.js';
import { MachineRow, machineRow, machinesText } from './machines.js';
import {
  Caller, DEFAULT_POLICY, Grant, Policy, Source, Tool, access, callDecision, classifyError, isReadOnly, readKind,
  parseToolRef, search, sourceId, statusOf, toolDoc, docsMarkdown, chatKey, parseChatGrant, conversationKey, shareHint, shareSource, withGrant,
} from './policy.js';

/** First sentence of an MCP description, without Args/Returns blocks, at most 110 chars. */
const plural = (n: number, one: string, few: string, many: string) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many}`;

function shortDescription(text?: string) {
  const plain = (text ?? '').split(/\n\s*(Args|Arguments|Parameters|Returns|Example)s?:/i)[0].replace(/\s+/g, ' ').trim();
  const first = plain.match(/^.*?[.!?](\s|$)/)?.[0]?.trim() ?? plain;
  return first.length > 110 ? first.slice(0, 107).trimEnd() + '…' : first;
}

const SCOPE_LABEL = { project: 'проектный', shared: 'общий' } as const;
const STATUS_LABEL: Record<string, string> = { ok: 'в порядке', offline: 'офлайн', stale: 'устарело', auth: 'нужен вход', error: 'ошибка', removed: 'удалён', unlisted: 'не прочитан' };

const MACHINE_TOOL_ABOUT = 'Состояние машин этого BB: какие на связи, когда были на связи, отвечают ли на команды и, для машин с экраном, '
  + 'спит ли экран и заблокирован ли вход. Смотри перед работой на другой машине и в начале расписания; не на связи или экран спит — '
  + 'скажи это и предложи, что сделать, а не обещай. Без аргументов, отвечает за секунды.';

export default function plugin(bb: any) {
  const settings = bb.settings.define({
    adminProjects: { type: 'string', label: 'Projects allowed to change scope and grants (JSON array of ids or names)', default: '["Личный помощник"]' },
    refreshHours: { type: 'number', label: 'tools/list refresh interval (hours)', default: 6 },
    staleHours: { type: 'number', label: 'Mark a source stale after (hours)', default: 24 },
    scanMinutes: { type: 'number', label: 'Config discovery interval (minutes)', default: 10 },
    ignoreServers: { type: 'string', label: 'Agent utility servers not to catalogue (JSON array of names)', default: '["context-mode"]' },
    notifyThread: { type: 'string', label: 'Thread to ask about new sources (empty = personal assistant owner thread)', default: '' },
  });
  const platform = platformTools(bb.sdk.plugins);
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const kv = bb.storage.kv;
  const sources = new Map<string, Source>();
  const policies = new Map<string, Policy>();
  const hostState = new Map<string, { name: string; connected: boolean }>();
  let loaded: Promise<void> | null = null;
  let discovering: Promise<any> | null = null;

  const policyOf = (id: string): Policy => {
    const p = policies.get(id) ?? DEFAULT_POLICY;
    return sources.get(id)?.locks?.strict ? { ...p, strict: true } : p;
  };
  // BB plugin agent tools: index only (they are already in every session); refreshed with discovery.
  let pluginSources: Source[] = [];
  let platformInstalled = false;
  async function indexPlugins() {
    try {
      const res: any = await bb.sdk.plugins.list();
      const list: any[] = Array.isArray(res) ? res : res?.plugins ?? [];
      platformInstalled = list.some((plugin: any) => plugin.id === 'personal-assistant' && plugin.enabled !== false);
      const now = Date.now();
      pluginSources = list.filter(p => p.enabled !== false && p.id !== 'tool-catalog').map(p => {
        const tools = (p.capabilities ?? []).filter((c: any) => c.kind === 'agent-tool').map((c: any) => ({ name: c.id, description: c.detail ?? '', annotations: {} }));
        return tools.length ? { id: `bb/${p.id}`, projectId: '', projectName: 'Плагины BB', hostId: '', hostName: 'BB', path: '', server: p.name ?? p.id, file: 'bbplugin', transport: 'bb', fingerprint: '', tools, info: { instructions: p.description }, listedAt: now, listedFingerprint: '', firstSeenAt: now, seenAt: now } as Source : null;
      }).filter(Boolean) as Source[];
      const at = Date.now();
      pluginSources.push({ id: 'bb/машины', projectId: '', projectName: 'Плагины BB', hostId: '', hostName: 'BB', path: '', server: 'Состояние машин',
        file: 'bbplugin', transport: 'bb', fingerprint: '', tools: [{ name: 'machine_status', description: MACHINE_TOOL_ABOUT, annotations: { readOnlyHint: true } }],
        info: { instructions: MACHINE_TOOL_ABOUT }, listedAt: at, listedFingerprint: '', firstSeenAt: at, seenAt: at } as Source);
    } catch (error) { bb.log.warn('tool-catalog plugin index: ' + String(error)); }
  }
  const connected = (hostId: string) => !!hostState.get(hostId)?.connected;

  // ---------- С104: machine state ----------
  // BB's own list of machines (on line, last seen) plus a quick look on each machine on line (display, lock).
  let machinesCache: { at: number; rows: MachineRow[] } | null = null;
  async function machinesStatus(): Promise<MachineRow[]> {
    if (machinesCache && Date.now() - machinesCache.at < 20_000) return machinesCache.rows;
    const hosts: any[] = await refreshHosts();
    const rows = await Promise.all(hosts.map(async h => {
      let probe: any = null;
      if (h.status === 'connected') {
        try { probe = await host.call('probe', {}, { hostId: h.id, timeoutMs: 6_000 }); }
        catch (error) { probe = /time|abort/i.test(String(error)) ? 'timeout' : 'error'; bb.log.warn(`tool-catalog probe ${h.name}: ${String(error)}`); }
      }
      return machineRow({ id: h.id, name: h.name, status: h.status, lastSeenAt: h.lastSeenAt ?? h.lastSeen ?? null }, probe);
    }));
    machinesCache = { at: Date.now(), rows };
    return rows;
  }

  async function load() {
    for (const key of await kv.list('source:')) {
      const s = await kv.get(key);
      if (!s) continue;
      s.tools = await loadTools(s.id, s.toolChunks ?? 0, s.tools);
      if (s.tools) toolsWritten.add(s.tools);
      sources.set(s.id, s);
    }
    for (const key of await kv.list('policy:')) { const p = await kv.get(key); if (p) policies.set(key.slice(7), p); }
  }
  // Tool lists (with schemas) can exceed the 256 KB kv value limit: store them in chunks.
  const CHUNK_BYTES = 180_000;
  async function loadTools(id: string, chunks: number, inline?: Tool[]) {
    if (!chunks) return inline;
    const out: Tool[] = [];
    for (let i = 0; i < chunks; i++) out.push(...((await kv.get(`tools:${id}:${i}`)) ?? []));
    return out;
  }
  async function saveTools(id: string, tools: Tool[], previousChunks: number) {
    const chunks: Tool[][] = [[]];
    let size = 0;
    for (const t of tools) {
      const n = Buffer.byteLength(JSON.stringify(t));
      const tool = n > CHUNK_BYTES ? { ...t, inputSchema: { type: 'object', description: 'Схема слишком велика для каталога' } } : t;
      if (size + n > CHUNK_BYTES && chunks[chunks.length - 1].length) { chunks.push([]); size = 0; }
      chunks[chunks.length - 1].push(tool); size += Math.min(n, CHUNK_BYTES);
    }
    for (let i = 0; i < chunks.length; i++) await kv.set(`tools:${id}:${i}`, chunks[i]);
    for (let i = chunks.length; i < previousChunks; i++) await kv.delete(`tools:${id}:${i}`);
    return chunks.length;
  }

  const ready = () => (loaded ??= load());
  const toolsWritten = new WeakSet<Tool[]>();
  async function saveSource(s: Source & { toolChunks?: number }) {
    sources.set(s.id, s);
    if (s.tools && !toolsWritten.has(s.tools)) {
      s.toolChunks = await saveTools(s.id, s.tools, s.toolChunks ?? 0);
      toolsWritten.add(s.tools);
    }
    const { tools: _omit, ...meta } = s;
    await kv.set('source:' + s.id, meta);
  }
  const savePolicy = async (id: string, p: Policy) => { policies.set(id, p); await kv.set('policy:' + id, p); recomputeExposure(); };

  async function refreshHosts() {
    const hosts = await bb.sdk.hosts.list();
    for (const h of hosts) hostState.set(h.id, { name: h.name, connected: h.status === 'connected' });
    return hosts;
  }

  /** Every live source is read (tools/list) so the registry can show its tools and a real status. */
  const needsListing = (s: Source) => !s.removedAt;

  async function listTools(s: Source) {
    try {
      const out = await host.call('list', { path: s.path, server: s.server, file: s.file }, { hostId: s.hostId, timeoutMs: 120_000 });
      const { createHash } = await import('node:crypto');
      const hash = createHash('sha256').update(JSON.stringify(out.tools)).digest('hex').slice(0, 16);
      if (hash !== s.toolsHash) Object.assign(s, { toolsHash: hash, docsUpdatedAt: Date.now() });
      Object.assign(s, { tools: out.tools, info: out.info, listedFingerprint: out.fingerprint, listedAt: Date.now(), lastError: undefined, errorKind: undefined });
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error).slice(0, 800);
      Object.assign(s, { lastError: message, errorKind: classifyError(message) });
    }
    await saveSource(s);
  }

  async function discover(opts: { force?: string } = {}) {
    await ready();
    const config = await settings.get();
    const [hosts, projects] = await Promise.all([refreshHosts(), bb.sdk.projects.list()]);
    const order = [...hosts].sort((a, b) => Number(b.role === 'server') - Number(a.role === 'server') || String(a.name).localeCompare(String(b.name)));
    const seen = new Set<string>();
    const fresh: string[] = [];
    const scannedOk = new Set<string>(); // `${projectId}\0${hostId}` scanned without error
    const now = Date.now();
    for (const h of order) {
      if (h.status !== 'connected') continue;
      for (const p of projects) for (const src of p.sources ?? []) {
        if (src.hostId !== h.id || !src.path) continue;
        let scan;
        try { scan = await host.call('scan', { path: src.path }, { hostId: h.id, timeoutMs: 20_000 }); }
        catch (error) { bb.log.warn(`tool-catalog scan ${h.name}:${src.path}: ${String(error)}`); continue; }
        if (!scan.error) scannedOk.add(p.id + '\0' + h.id);
        const ignore = new Set<string>(JSON.parse(config.ignoreServers || '[]'));
        for (const found of scan.servers) {
          if (ignore.has(found.server)) continue;
          let id = sourceId(p.name, found.server);
          const owner = sources.get(id);
          if ((owner && !owner.removedAt && owner.hostId !== h.id && connected(owner.hostId)) || seen.has(id)) id = sourceId(p.name, found.server, h.name);
          if (seen.has(id)) continue;
          seen.add(id);
          const prev = sources.get(id);
          if (!prev) fresh.push(id);
          const next: Source = {
            ...(prev ?? { firstSeenAt: now }), id, projectId: p.id, projectName: p.name, hostId: h.id, hostName: h.name,
            path: src.path, server: found.server, file: found.file, native: found.native, locks: found.locks, transport: found.transport, fingerprint: found.fingerprint,
            seenAt: now, removedAt: undefined,
          } as Source;
          await saveSource(next);
        }
      }
    }
    for (const s of sources.values()) {
      if (seen.has(s.id)) continue;
      if (scannedOk.has(s.projectId + '\0' + s.hostId) && !s.removedAt) { s.removedAt = now; await saveSource(s); }
      if (s.removedAt && now - s.removedAt > 7 * 86400_000) { sources.delete(s.id); await kv.delete('source:' + s.id); for (const k of await kv.list(`tools:${s.id}:`)) await kv.delete(k); await kv.delete('policy:' + s.id); policies.delete(s.id); }
    }
    const refreshMs = config.refreshHours * 3600_000;
    for (const s of sources.values()) {
      if (!needsListing(s) || !connected(s.hostId)) continue;
      const due = opts.force === s.id || opts.force === '*' || !s.listedAt || s.listedFingerprint !== s.fingerprint
        || now - s.listedAt > refreshMs || (s.lastError && now - (s.listedAt ?? 0) > 15 * 60_000);
      if (due) { try { await listTools(s); } catch (error) { bb.log.warn(`tool-catalog list ${s.id}: ${String(error)}`); } }
    }
    await indexPlugins();
    const bootstrapped = await kv.get('bootstrapped');
    if (!bootstrapped) await kv.set('bootstrapped', { at: now });
    else {
      const ask = fresh.map(id => sources.get(id)!).filter(s => s && s.locks?.shareable !== false);
      if (ask.length) await announce(ask);
    }
    return summary();
  }

  /** Ask the owner (through the personal assistant thread) whether a newly connected server should be opened to other projects. */
  async function ownerThread(): Promise<string | null> {
    const configured = String((await settings.get()).notifyThread ?? '').trim();
    if (configured) return configured;
    try {
      const { execFile } = await import('node:child_process');
      const out = await new Promise<string>((resolve, reject) => execFile(process.env.BB_CLI || 'bb', ['personal-assistant', 'owner-thread'], { timeout: 15_000 }, (e, so) => (e ? reject(e) : resolve(String(so)))));
      return out.match(/thr_[a-z0-9]+/)?.[0] ?? null;
    } catch { return null; }
  }
  async function announce(list: Source[]) {
    const threadId = await ownerThread();
    if (!threadId) { bb.log.warn('tool-catalog: no owner thread to ask about new sources'); return; }
    const lines = list.map(s => {
      const tools = s.tools ?? [];
      const reads = tools.filter(t => isReadOnly(t, policyOf(s.id))).length;
      return `• «${s.server}» — проект «${s.projectName}», машина ${s.hostName}, ${tools.length ? `${plural(tools.length, 'инструмент', 'инструмента', 'инструментов')} (чтение ${reads}, изменение ${tools.length - reads})` : `инструменты не прочитаны${s.lastError ? ': ' + s.lastError.slice(0, 120) : ''}`}. id: ${s.id}`;
    });
    const text = `Владельцу в Telegram от каталога инструментов BB: подключён новый MCP-сервер${list.length > 1 ? 'ы' : ''}:\n${lines.join('\n')}\n\nСейчас ${list.length > 1 ? 'они видны' : 'он виден'} только своему проекту. Открыть другим проектам? Варианты: 1) всем на чтение; 2) всем полностью; 3) выбранным проектам; 4) оставить только своему.\n${shareHint(list.length === 1 ? list[0].id : '<id>')}`;
    try { await bb.sdk.threads.send({ threadId, mode: 'auto', input: [{ type: 'text', text, mentions: [] }] }); }
    catch (error) { bb.log.warn('tool-catalog announce: ' + String(error)); }
  }
  const runDiscover = (opts: { force?: string } = {}) => (discovering ??= discover(opts).finally(() => { discovering = null; }));

  const threadInfo = new Map<string, { hostId: string | null; engine: 'claude' | 'codex' | null }>();
  async function infoOfThread(threadId: string) {
    const cached = threadInfo.get(threadId);
    if (cached) return cached;
    const info: { hostId: string | null; engine: 'claude' | 'codex' | null } = { hostId: null, engine: null };
    try {
      const detail = await bb.sdk.threads.get({ threadId });
      const provider = String(detail.thread?.providerId ?? detail.providerId ?? '');
      info.engine = provider.startsWith('claude') ? 'claude' : provider.startsWith('codex') ? 'codex' : null;
      const envId = detail.thread?.environmentId ?? detail.environmentId;
      if (envId) info.hostId = (await bb.sdk.environments.get({ environmentId: envId })).hostId ?? null;
    } catch { /* unknown: no dedup */ }
    threadInfo.set(threadId, info);
    return info;
  }
  // Grants by Telegram chat: the bridge says which chat and topic a thread (or its parent) talks to. Asked only while
  // some grant names a chat; cached for 5 minutes. No bridge, an older bridge or an error — no chat, so a chat grant
  // simply does not apply (closed by default).
  const chatCache = new Map<string, { at: number; chat?: string; error?: string }>();
  async function chatOf(threadId?: string, force = false): Promise<string | undefined> {
    if (!threadId || (!force && ![...policies.values()].some(p => p.grants.some(g => g.chats?.length)))) return undefined;
    const hit = chatCache.get(threadId);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.chat;
    let chat: string | undefined, why: string | undefined;
    try {
      // The SDK's plugin-to-plugin call: no CLI, no environment of a child process, the answer checked by its schema.
      const answer = await bb.sdk.plugins.callRpc({
        pluginId: 'telegram-projects', method: 'conversationOf', input: { threadId },
        outputSchema: z.object({ kind: z.enum(['owner', 'group', 'person']), chatId: z.number(), topicId: z.number() }).nullable(),
      });
      chat = conversationKey(answer);
    } catch (error) {
      why = 'rpc: ' + String(error).slice(0, 300);
      bb.log.warn('tool-catalog conversationOf (rpc): ' + String(error));
      try {  // an older BB without plugins.callRpc: the same call through the CLI
        const { spawn } = await import('node:child_process');
        const out = await new Promise<string>((resolve, reject) => {
          const child = spawn(process.env.BB_CLI || 'bb', ['plugin', 'rpc', 'call', 'telegram-projects', 'conversationOf', '--input-file', '/dev/stdin', '--json'], { stdio: ['pipe', 'pipe', 'pipe'] });
          let text = '', err = '';
          const timer = setTimeout(() => child.kill(), 15_000);
          child.stdout.on('data', d => { text += d; });
          child.stderr.on('data', d => { err += d; });
          child.on('error', reject);
          child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(text) : reject(new Error(`conversationOf via CLI: exit ${code} ${err.slice(0, 200)}`)); });
          child.stdin.end(JSON.stringify({ threadId }));
        });
        chat = conversationKey(out);
      } catch (cliError) { why += '; cli: ' + String(cliError).slice(0, 300); bb.log.warn('tool-catalog conversationOf (cli): ' + String(cliError)); }
    }
    chatCache.set(threadId, { at: Date.now(), chat, error: chat ? undefined : why });
    return chat;
  }
  async function callerFromThread(threadId: string | undefined, via: Caller['via']): Promise<Caller | null> {
    if (!threadId) return null;
    try {
      const detail = await bb.sdk.threads.get({ threadId });
      const projectId = detail.thread?.projectId ?? detail.projectId;
      return projectId ? { projectId, threadId, via, chat: await chatOf(threadId) } : null;
    } catch { return null; }
  }
  /** Already loaded natively in the caller's session (its engine reads this project's config on this host) — don't offer it twice. */
  async function nativeForCaller(s: Source, caller: Caller) {
    if (s.projectId !== caller.projectId || !caller.threadId || s.file === 'catalog') return false; // catalog entry = explicit override of the native one
    const native = s.native ?? (s.file === 'mcp' ? ['claude'] : []);
    if (!native.length) return false;
    const info = await infoOfThread(caller.threadId);
    return info.hostId === s.hostId && !!info.engine && native.includes(info.engine);
  }

  async function status(s: Source) {
    const config = await settings.get();
    return statusOf(s, connected(s.hostId), Date.now(), config.staleHours * 3600_000);
  }

  async function visibleEntries(caller: Caller) {
    const out: { source: Source; tool: Tool }[] = [];
    for (const s of [...sources.values(), ...pluginSources]) {
      if (s.removedAt || !access(s, policyOf(s.id), caller) || await nativeForCaller(s, caller)) continue;
      for (const tool of s.tools ?? []) out.push({ source: s, tool });
    }
    return out;
  }

  async function line(s: Source, tool: Tool, caller: Caller) {
    if (s.id === platformSource && tool.inputSchema) return `${platformRef(tool.name)} — ${shortDescription(tool.description)} [платформа BB; напрямую, если инструмент есть, иначе нативный tool_call]`;
    if (s.file === 'bbplugin') return `${tool.name} — ${shortDescription(tool.description)} [плагин BB «${s.server}»; вызывай напрямую по имени ${tool.name}, если он есть в сессии]`;
    const policy = policyOf(s.id);
    const level = access(s, policy, caller);
    const flags = [
      policy.scope === 'shared' ? 'общий' : `проектный: ${s.projectName}`,
      s.hostName,
      isReadOnly(tool, policy) ? 'чтение' : (level === 'read' ? 'запись — нет доступа' : 'запись'),
    ];
    const st = await status(s);
    if (st !== 'ok') flags.push(STATUS_LABEL[st]);
    const desc = shortDescription(tool.description);
    return `${s.id}.${tool.name} — ${desc} [${flags.join('; ')}]`;
  }

  async function doSearch(caller: Caller, query: string, limit = 10) {
    await ready();
    const entries = await visibleEntries(caller);
    const tools = await platform.list(caller);
    if (tools.length) {
      const source = { id: platformSource, server: 'Personal Assistant', projectName: 'Плагины BB', file: 'bbplugin' } as Source;
      const directNames = new Set(tools.map(tool => tool.name));
      for (let i = entries.length - 1; i >= 0; --i) {
        if (entries[i].source.id === platformSource && directNames.has(entries[i].tool.name)) entries.splice(i, 1);
      }
      for (const tool of tools) entries.push({ source, tool });
    }
    const hits = search(entries, query, limit);
    if (!hits.length) return 'Ничего не найдено среди разрешённых этому проекту инструментов. Уточни назначение другими словами (можно по-английски) или спроси владельца о доступе.';
    const lines = await Promise.all(hits.map(h => line(h.source, h.tool, caller)));
    return lines.join('\n') + '\n\nКарточка источника (что это, что можно и нельзя): describe <источник>. Схема инструмента: describe <источник>.<инструмент>. Вызов: tool_call / bb tools call <имя> --args \'{...}\'.';
  }

  async function resolve(caller: Caller, ref: string) {
    await ready();
    const plain = ref.trim();
    const plugin = pluginSources.find(p => p.tools?.some(t => t.name === plain || `${p.id}.${t.name}` === plain));
    if (plugin) throw new Error(`${plain} — инструмент плагина BB «${plugin.server}». Он не вызывается через каталог: вызывай его напрямую по имени (в Claude — mcp__bb-bridge__${plain.split('.').pop()}), если он есть в сессии.`);
    const parsed = parseToolRef(plain);
    const s = parsed && sources.get(parsed.sourceId);
    // Unknown and forbidden look the same to the caller: the catalog does not reveal sources it may not see.
    if (!parsed || !s || s.removedAt || !access(s, policyOf(s.id), caller)) throw new Error(`Нет доступа или нет такого инструмента: ${ref}. Найди нужный через bb tools search.`);
    let tool = s.tools?.find(t => t.name === parsed.tool);
    if (!tool && connected(s.hostId)) { await listTools(s); tool = s.tools?.find(t => t.name === parsed.tool); }
    if (!tool) throw new Error(`Инструмента ${parsed.tool} нет в источнике ${s.id} (статус: ${STATUS_LABEL[await status(s)]}).`);
    return { s, tool };
  }

  /** Source card: what it really is, what the caller may do through the catalog, what is forbidden and why, how to ask for more. */
  async function sourceCard(s: Source, caller: Caller) {
    const policy = policyOf(s.id);
    const level = access(s, policy, caller);
    const tools = s.tools ?? [];
    const reads = tools.filter(t => isReadOnly(t, policy));
    const writes = tools.filter(t => !isReadOnly(t, policy));
    const verbs = (list: Tool[]) => {
      const m = new Map<string, number>();
      for (const t of list) { const v = t.name.replace(/^[a-z0-9]+_(?=(get|list|read|search|find|create|update|delete|add|set|manage|apply|prepare|preview|publish)_)/i, '').split('_')[0]!; m.set(v, (m.get(v) ?? 0) + 1); }
      return [...m].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([v, n]) => `${v} (${n})`).join(', ');
    };
    const c = s.info?.card ?? {};
    const kind = s.file === 'bbplugin' ? 'плагин BB' : s.transport === 'cli' ? 'команда на машине' : `MCP-сервер (${s.transport})`;
    const underlying = c.underlying ?? (s.file === 'bbplugin' ? `Инструменты плагина BB «${s.server}», выдаются тредам самим BB.`
      : `${kind} «${s.info?.title ?? s.info?.name ?? s.server}»${s.info?.version ? ' v' + s.info.version : ''} из проекта «${s.projectName}», запускается на машине ${s.hostName} с её доступами; через каталог видны все ${tools.length} инструментов, которые сервер объявил (tools/list).`);
    const forbidden = [...(c.forbidden ?? [])];
    if (level === 'read') forbidden.push(`Изменения (${writes.length} инструментов) — этому проекту выдан доступ только на чтение.`);
    if (policy.strict) forbidden.push('Вызов через bb tools в оболочке — источник строгий, только tool_call агента; изменения не из Code Mode.');
    if (s.locks?.shareable === false) forbidden.push('Открывать другим проектам — запрещено владельцем.');
    if (!level) forbidden.unshift('Этому проекту/треду источник не выдан.');
    const allowed = c.allowed ?? [
      reads.length ? `Чтение: ${reads.length} — ${verbs(reads)}` : '',
      writes.length && level === 'all' ? `Изменения: ${writes.length} — ${verbs(writes)}` : '',
    ].filter(Boolean);
    const extend = c.extend ?? (s.file === 'bbplugin' ? 'Расширяется самим плагином BB.'
      : `Нужен доступ шире или другой проект — попроси владельца через личного помощника (bb tools share/grant ${s.id}). Нужен инструмент, которого нет, — его добавляет сервер/конфиг проекта «${s.projectName}».`);
    return {
      source: s.id, kind, what: shortDescription(s.info?.instructions) || s.server,
      ...((s.info?.instructions ?? '').length > shortDescription(s.info?.instructions).length + 20 ? { about: (s.info?.instructions ?? '').slice(0, 1200) } : {}),
      underlying, owner: { project: s.projectName, host: s.hostName }, scope: SCOPE_LABEL[policy.scope], yourAccess: level ?? 'нет',
      status: STATUS_LABEL[await status(s)], allowed, forbidden, extend,
      tools: tools.map(t => `${t.name}${isReadOnly(t, policy) ? '' : ' (запись)'} — ${shortDescription(t.description)}`).slice(0, 80),
      next: `Схема и пример одного инструмента: describe ${s.id}.<инструмент>; полная документация: bb tools docs ${s.id}`,
      docsUpdatedAt: s.docsUpdatedAt ?? s.listedAt ?? null,
    };
  }

  async function sourceDocs(caller: Caller, id: string) {
    await ready();
    const s = sources.get(id) ?? pluginSources.find(p => p.id === id);
    if (!s || s.removedAt || !access(s, policyOf(s.id), caller)) throw new Error(`Нет доступа или нет такого источника: ${id}.`);
    const card = await sourceCard(s, caller);
    const docs = (s.tools ?? []).map(t => toolDoc(t, policyOf(s.id)));
    return { card, docs, updatedAt: s.docsUpdatedAt ?? s.listedAt ?? null, markdown: docsMarkdown({ id: s.id, what: card.what, underlying: card.underlying, allowed: card.allowed, forbidden: card.forbidden, extend: card.extend }, docs) };
  }

  async function doDescribe(caller: Caller, ref: string) {
    await ready();
    const platformName = platformToolName(ref);
    if (platformName) {
      const tool = (await platform.list(caller)).find(tool => tool.name === platformName);
      if (!tool) throw new Error('Нет доступа или нет такого инструмента платформы в нативном каталоге.');
      return { tool: platformRef(tool.name), description: tool.description, inputSchema: tool.inputSchema, access: 'native tool_call' };
    }
    const asSource = sources.get(ref.trim()) ?? pluginSources.find(p => p.id === ref.trim());
    if (asSource) {
      if (asSource.removedAt || !access(asSource, policyOf(asSource.id), caller)) throw new Error(`Нет доступа или нет такого источника: ${ref}.`);
      return sourceCard(asSource, caller);
    }
    const { s, tool } = await resolve(caller, ref);
    const policy = policyOf(s.id);
    return {
      tool: `${s.id}.${tool.name}`, ...(({ name: _n, ...d }) => d)(toolDoc(tool, policy)), inputSchema: tool.inputSchema ?? { type: 'object' },
      readOnly: isReadOnly(tool, policy), access: access(s, policy, caller), scope: SCOPE_LABEL[policy.scope],
      owner: { project: s.projectName, host: s.hostName }, status: STATUS_LABEL[await status(s)],
    };
  }

  async function doCall(caller: Caller, ref: string, args: Record<string, unknown>) {
    const platformName = platformToolName(ref);
    if (platformName) {
      return { content: [{ type: 'text', text: await platform.invoke(caller, platformName, args) }], executedOn: 'BB' };
    }
    const { s, tool } = await resolve(caller, ref);
    const decision = callDecision(s, policyOf(s.id), tool, caller);
    if (!decision.ok) throw new Error(decision.reason);
    if (!connected(s.hostId)) await refreshHosts();
    if (!connected(s.hostId)) throw new Error(`Хост ${s.hostName} офлайн — инструмент ${s.id}.${tool.name} сейчас недоступен.`);
    bb.log.info(`tool-catalog call ${s.id}.${tool.name} by project=${caller.projectId} thread=${caller.threadId ?? '-'} via=${caller.via} host=${s.hostName}`);
    const result = await host.call('call', { path: s.path, server: s.server, file: s.file, tool: tool.name, arguments: args, maxBytes: 200_000 }, { hostId: s.hostId, timeoutMs: 120_000 });
    return { ...result, executedOn: s.hostName };
  }

  async function doRun(caller: Caller, code: string, signal?: AbortSignal) {
    const codeCaller = { ...caller, via: 'code' } as const;
    if (!code.trim()) throw new Error('Пустой код.');
    if (code.length > 20_000) throw new Error('Код длиннее 20 000 символов.');
    bb.log.info(`tool-catalog run by project=${caller.projectId} thread=${caller.threadId ?? '-'} via=${caller.via}`);
    return runCode(code, {
      call: async (tool, args) => toValue(await doCall(codeCaller, tool, args)),
      search: query => doSearch(codeCaller, query, 10),
      describe: tool => doDescribe(codeCaller, tool),
    }, { signal });
  }

  async function summary(filter?: Caller) {
    await ready();
    const rows = [];
    for (const s of [...sources.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      if (filter && !access(s, policyOf(s.id), filter)) continue;
      const p = policyOf(s.id);
      rows.push({
        id: s.id, project: s.projectName, host: s.hostName, server: s.server, file: s.file, transport: s.transport,
        scope: p.scope, status: await status(s), tools: s.tools?.length ?? 0, listedAt: s.listedAt ?? null,
        lastError: s.lastError ?? null, registeredBy: { project: s.projectName, host: s.hostName, file: s.file === 'mcp' ? '.mcp.json' : '.bb/tool-sources.json' },
        grants: p.grants.map(g => ({ project: g.project, mode: g.mode, threads: g.threads ?? null, chats: g.chats ?? null, by: g.by })), strict: !!p.strict, disabled: !!p.disabled,
      });
    }
    return rows;
  }

  // ---------- admin (scope & grants) ----------
  async function adminCaller(threadId?: string) {
    const caller = await callerFromThread(threadId, 'cli');
    if (!caller) throw new Error('Изменять доступы можно только из треда проекта-администратора (BB_THREAD_ID не определён).');
    const allowed = z.array(z.string()).parse(JSON.parse((await settings.get()).adminProjects));
    const projects = await bb.sdk.projects.list();
    const ids = new Set(allowed.map(a => projects.find((p: any) => p.id === a || p.name === a)?.id).filter(Boolean));
    if (!ids.has(caller.projectId)) throw new Error('Этот проект не вправе менять доступы каталога. Попроси владельца или помощника.');
    return caller;
  }
  async function resolveProject(ref: string) {
    if (ref === '*') return '*';
    const projects = await bb.sdk.projects.list();
    const p = projects.find((x: any) => x.id === ref || x.name === ref);
    if (!p) throw new Error(`Проект не найден: ${ref}`);
    return p.id as string;
  }
  async function requireSource(id: string) {
    await ready();
    const s = sources.get(id);
    if (!s) throw new Error(`Источник не найден: ${id}. Список: bb tools sources`);
    return s;
  }

  // ---------- UI registry (read-only view for the sidebar page) ----------
  async function registry() {
    await ready();
    const projects = await bb.sdk.projects.list();
    const name = (id: string) => (id === '*' ? 'все проекты' : projects.find((p: any) => p.id === id)?.name ?? id);
    const rows = (await summary()).filter(r => r.status !== 'removed' || Date.now() - (sources.get(r.id)?.removedAt ?? 0) < 86400_000);
    return {
      hosts: [...hostState.entries()].map(([id, h]) => ({ id, name: h.name, connected: h.connected })),
      sources: (await Promise.all(rows.map(async r => {
        const src = sources.get(r.id);
        const policy = policyOf(r.id);
        const tools = (src?.tools ?? []).map(t => ({ name: t.name, summary: shortDescription(t.description), readOnly: isReadOnly(t, policy), readHow: readKind(t, policy) }));
        const about = shortDescription(src?.info?.instructions) || [src?.info?.title, src?.info?.name].filter(Boolean).join(' — ') || '';
        const reads = tools.filter(t => t.readOnly).length;
        const kind = src?.transport === 'cli' ? 'cli' : 'mcp';
        const card = src ? await sourceCard(src, { projectId: src.projectId, via: 'agent' }) : null;
        return { ...r, kind, card: card && { underlying: card.underlying, allowed: card.allowed, forbidden: card.forbidden, extend: card.extend }, locked: src?.locks?.shareable === false, about, version: src?.info?.version ?? null, reads, tools, toolCount: tools.length, grants: r.grants.map(g => ({ ...g, projectName: name(g.project) })) };
      }))).concat(pluginSources.map(p => {
        const tools = (p.tools ?? []).map(t => ({ name: t.name, summary: shortDescription(t.description), readOnly: isReadOnly(t, DEFAULT_POLICY), readHow: readKind(t, DEFAULT_POLICY) }));
        return { id: p.id, project: 'Плагины BB', host: 'BB', server: p.server, file: 'bbplugin', transport: 'bb', scope: 'shared', status: 'ok', kind: 'bbplugin', locked: false,
          about: shortDescription(p.info?.instructions), version: null, reads: tools.filter(t => t.readOnly).length, tools, toolCount: tools.length, listedAt: p.listedAt ?? null, lastError: null,
          grants: [], strict: false, disabled: false, registeredBy: { project: 'BB', host: 'BB', file: 'плагин BB' } } as any;
      })),
      checkedAt: Date.now(),
    };
  }
  bb.rpc.register(rpcContract, {
    registry,
    async docs(input: { source: string }) {
      await ready();
      const s = sources.get(input.source) ?? pluginSources.find(p => p.id === input.source);
      if (!s) throw new Error('Нет такого источника');
      return sourceDocs({ projectId: s.projectId, via: 'agent' }, s.id).catch(() => ({ docs: (s.tools ?? []).map(t => toolDoc(t, policyOf(s.id))), updatedAt: s.docsUpdatedAt ?? null }));
    },
    async refresh(input: { source?: string }) { void runDiscover({ force: input.source ?? '*' }).catch(e => bb.log.warn(String(e))); return registry(); },
  });

  // ---------- CLI ----------
  const flag = (argv: string[], name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const has = (argv: string[], name: string) => argv.includes(name);
  const ok = (stdout: string) => ({ exitCode: 0, stdout: stdout.endsWith('\n') ? stdout : stdout + '\n' });
  const fail = (message: string, code = 1) => ({ exitCode: code, stderr: message + '\n' });
  const usage = `bb tools search <назначение>       найти инструмент (только разрешённые этому проекту)
bb tools describe <имя>             схема одного инструмента
bb tools call <имя> --args '<json>' вызвать (выполняется на хосте-владельце)
bb tools run --code '<js>'          Code Mode: цепочка вызовов, в ответ — только итог
bb tools sources [--json]           реестр источников и статусы
bb tools whoami [--json]            есть ли у этого разговора инструменты каталога и почему
bb tools machines [--json]          какие машины на связи, спит ли экран — перед работой на другой машине
bb tools docs <источник> [--json]   документация: назначение, поля, примеры, ответ
bb tools refresh [<источник>|--all] перечитать конфиги и tools/list
Администрирование (проект-администратор):
bb tools share <источник> [--project <id|имя|*> [--read-only|--all] [--thread <id>] [--chat …]] [--off]
                                                         сделать общим (сам по себе никого не открывает); с --project — сразу открыть только этому проекту / --off вернуть проектным
bb tools grant <источник> --project <id|имя|*> [--read-only|--all] [--thread <id>] [--chat owner|person:<id>|group:<id>[:<тема>]]
bb tools revoke <источник> --project <id|имя|*> [--chat …]
bb tools strict <источник> [--off]                       вызов только через tool_call агента
bb tools read-tools <источник> <tool,...>                отметить инструменты как читающие`;

  bb.cli.register({
    name: 'tools',
    summary: 'Общий каталог инструментов: search / describe / call',
    rendersHelp: true,
    commands: [
      { name: 'search', summary: 'Найти инструмент по назначению', usage: 'bb tools search <запрос>' },
      { name: 'describe', summary: 'Схема одного инструмента', usage: 'bb tools describe <имя>' },
      { name: 'call', summary: 'Вызвать инструмент', usage: "bb tools call <имя> --args '<json>'" },
      { name: 'run', summary: 'Code Mode: цепочка вызовов, в ответ только итог', usage: "bb tools run --code '<js>'" },
      { name: 'sources', summary: 'Реестр источников и статусы', usage: 'bb tools sources [--json]' },
    ],
    async run(argv: string[], ctx: any) {
      const [cmd, ...rest] = argv;
      try {
        if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return ok(usage);
        if (cmd === 'refresh') { const out = await runDiscover({ force: has(rest, '--all') ? '*' : rest[0] }); return ok(`Обновлено. Источников: ${out.length}.`); }
        if (['share', 'grant', 'revoke', 'strict', 'read-tools'].includes(cmd)) {
          const admin = await adminCaller(ctx.threadId);
          const s = await requireSource(rest[0] ?? '');
          const p: Policy = structuredClone(policyOf(s.id));
          const stamp = { updatedBy: admin.threadId!, updatedAt: Date.now() };
          const grantFromFlags = async (): Promise<Grant | string> => {
            const project = await resolveProject(flag(rest, '--project') ?? '');
            const thread = flag(rest, '--thread');
            const chatText = flag(rest, '--chat');
            const chat = chatText === undefined ? undefined : parseChatGrant(chatText);
            if (chatText !== undefined && !chat) return '--chat: owner, person:<id>, group:<id> или group:<id>:<тема>';
            return { project, mode: has(rest, '--all') ? 'all' : 'read', ...(thread ? { threads: [thread] } : {}), ...(chat ? { chats: [chat] } : {}), by: admin.threadId!, at: Date.now() };
          };
          let note = '';
          if (cmd === 'share') {
            const off = has(rest, '--off');
            if (!off && s.locks?.shareable === false) return fail(`${s.id} закрыт владельцем: делиться им с другими проектами нельзя (policy.shareable=false в конфиге).`);
            const wasShared = p.scope === 'shared' && p.grants.length > 0;
            let grant: Grant | undefined;
            if (!off && flag(rest, '--project') !== undefined) { const g = await grantFromFlags(); if (typeof g === 'string') return fail(g); grant = g; }
            Object.assign(p, shareSource(p, { off, grant }));
            if (!off && wasShared) note = ' Источник уже был общим: выданный раньше доступ сохранён, share его не меняет (убрать — bb tools revoke).';
          }
          if (cmd === 'grant') {
            if (p.scope !== 'shared') return fail(`${s.id} — проектный источник. Открыть одной командой: bb tools share ${s.id} --project <id|имя|*> [--read-only|--all]`);
            const g = await grantFromFlags(); if (typeof g === 'string') return fail(g);
            Object.assign(p, withGrant(p, g));
          }
          if (cmd === 'revoke') {
            const project = await resolveProject(flag(rest, '--project') ?? ''); const chat = flag(rest, '--chat');
            p.grants = p.grants.filter(x => !(x.project === project && (chat === undefined || x.chats?.includes(chat))));
          }
          if (cmd === 'strict') p.strict = !has(rest, '--off');
          if (cmd === 'read-tools') p.readTools = (rest[1] ?? '').split(',').map(x => x.trim()).filter(Boolean);
          await savePolicy(s.id, { ...p, ...stamp });
          if (p.scope === 'shared' && !s.listedAt) await listTools(s);
          return ok(`${s.id}: ${SCOPE_LABEL[p.scope]}; доступ: ${p.grants.map(g => `${g.project}=${g.mode}`).join(', ') || 'только проект-владелец'}${p.strict ? '; строгий' : ''}.${note} Новые инструменты агента появятся в тредах со следующего запуска сессии.`);
        }
        if (cmd === 'machines') {  // no thread needed: scripts and schedules ask too
          const rows = await machinesStatus();
          return ok(has(rest, '--json') ? JSON.stringify(rows, null, 2) : machinesText(rows));
        }
        const caller = await callerFromThread(ctx.threadId, 'cli');
        if (!caller) return fail('Каталог доступен из треда BB (нужен BB_THREAD_ID).');
        if (cmd === 'search') return ok(await doSearch(caller, rest.filter(a => !a.startsWith('--')).join(' '), Number(flag(rest, '--limit') ?? 10)));
        if (cmd === 'describe') return ok(JSON.stringify(await doDescribe(caller, rest[0] ?? ''), null, 2));
        if (cmd === 'call') {
          const raw = flag(rest, '--args') ?? '{}';
          let args;
          try { args = z.record(z.string(), z.any()).parse(JSON.parse(raw)); } catch { return fail('--args должен быть JSON-объектом'); }
          const r = await doCall(caller, rest[0] ?? '', args);
          return { exitCode: r.isError ? 2 : 0, stdout: JSON.stringify(r, null, 2) + '\n' };
        }
        if (cmd === 'docs') { const d = await sourceDocs(caller, rest[0] ?? ''); return ok(has(rest, '--json') ? JSON.stringify(d.docs, null, 2) : d.markdown); }
        if (cmd === 'run') {
          const code = flag(rest, '--code');
          if (!code) return fail("Нужен --code '<js>': например --code 'const r = await tools.call(\"<имя>\", {...}); return r.length'");
          const r = await doRun(caller, code, ctx.signal);
          return { exitCode: r.ok ? 0 : 2, stdout: JSON.stringify(r, null, 2) + '\n' };
        }
        if (cmd === 'whoami') {
          // Why a conversation has (or lacks) the catalog tools: plugin tools reach a provider session when it starts.
          const detail = await bb.sdk.threads.get({ threadId: caller.threadId }).catch(() => null);
          const created = Date.parse(detail?.thread?.createdAt ?? detail?.createdAt ?? '') || 0;
          const since = exposedSince.get(caller.projectId) ?? exposedSince.get('*');
          const mounted = exposed.has('*') || exposed.has(caller.projectId);
          const visible = (await visibleEntries(caller)).length;
          const chat = caller.chat ?? await chatOf(caller.threadId, true);
          const info = { project: caller.projectId, thread: caller.threadId, chat: chat ?? null, chatError: (!chat && caller.threadId && chatCache.get(caller.threadId)?.error) || null, mounted,
            mountedSince: since ? new Date(since).toISOString() : null, threadCreated: created ? new Date(created).toISOString() : null, visibleTools: visible };
          const hint = !mounted ? 'Проекту ничего не выдано и в нём нет .bb/tool-sources.json: инструментов каталога у его разговоров нет.'
            : created && since && created < since ? 'Разговор начат раньше, чем проект получил инструменты каталога (или раньше перезапуска плагина): если его сессия с тех пор не начиналась заново, инструментов в ней нет. Начни новую сессию (новый тред или смена модели); пока — bb tools search/describe/call.'
            : 'Инструменты каталога выдаются этому проекту; в сессии, начатой после ' + (info.mountedSince ?? 'запуска плагина') + ', они есть (в Codex поиск называется catalog_search).';
          return ok(has(rest, '--json') ? JSON.stringify({ ...info, hint }, null, 2) : `${hint}\n${JSON.stringify(info)}`);
        }
        if (cmd === 'sources') {
          const rows = await summary(caller);
          if (has(rest, '--json')) return ok(JSON.stringify(rows, null, 2));
          return ok(rows.map(r => `${r.id}  ${SCOPE_LABEL[r.scope as 'project']}  ${r.host}  ${STATUS_LABEL[r.status]}  инструментов: ${r.tools}${r.grants.length ? '  доступ: ' + r.grants.map(g => `${g.project}=${g.mode}`).join(',') : ''}`).join('\n') || 'Источников, видимых этому проекту, нет.');
        }
        return fail(usage, 64);
      } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
    },
  });

  // ---------- agent tools ----------
  const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  const agentCaller = async (ctx: any): Promise<Caller> => ({ projectId: ctx.projectId, threadId: ctx.threadId, via: 'agent', chat: await chatOf(ctx.threadId) });
  const guard = async (fn: () => Promise<unknown>) => {
    try { return text(await fn()); } catch (error) { return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
  };
  bb.agents.registerTool({
    name: 'tool_search', description: 'Найти внешний инструмент (MCP на любом хосте BB) по назначению: «прочитать google таблицу», «список встреч». Возвращает до 10 имён с пометками; схему бери через tool_describe.',
    parameters: z.object({ query: z.string().min(1).max(300), limit: z.number().int().min(1).max(30).optional() }).strict(),
    execute: (input: any, ctx: any) => guard(async () => doSearch(await agentCaller(ctx), input.query, input.limit ?? 10)),
  });
  bb.agents.registerTool({
    name: 'catalog_search', description: 'То же, что tool_search (имя для Codex, где tool_search занят встроенным инструментом). Найти внешний инструмент (MCP на любом хосте BB) по назначению: «прочитать google таблицу», «список встреч». Возвращает до 10 имён с пометками; схему бери через tool_describe.',
    parameters: z.object({ query: z.string().min(1).max(300), limit: z.number().int().min(1).max(30).optional() }).strict(),
    execute: (input: any, ctx: any) => guard(async () => doSearch(await agentCaller(ctx), input.query, input.limit ?? 10)),
  });
  bb.agents.registerTool({
    name: 'tool_describe', description: 'По имени источника (например личный-помощник/github) — карточка: что это на самом деле, что разрешено и запрещено через каталог и почему, как попросить расширение. По полному имени инструмента — его схема.',
    parameters: z.object({ tool: z.string().min(3).max(400) }).strict(),
    execute: (input: any, ctx: any) => guard(async () => doDescribe(await agentCaller(ctx), input.tool)),
  });
  bb.agents.registerTool({
    name: 'tool_call', description: 'Вызвать инструмент каталога на его хосте-владельце (секреты остаются там). Аргументы — по схеме из tool_describe.',
    parameters: z.object({ tool: z.string().min(3).max(400), arguments: z.record(z.string(), z.any()).default({}) }).strict(),
    async execute(input: any, ctx: any) {
      try {
        const r = await doCall(await agentCaller(ctx), input.tool, input.arguments ?? {});
        const parts = r.content.filter((p: any) => p?.type === 'text' || p?.type === 'image');
        if (!parts.length && r.structuredContent !== undefined) parts.push({ type: 'text', text: JSON.stringify(r.structuredContent) });
        if (r.truncated) parts.push({ type: 'text', text: '[результат обрезан каталогом]' });
        parts.push({ type: 'text', text: `[выполнено на хосте ${r.executedOn}]` });
        return { content: parts, isError: r.isError };
      } catch (error) {
        return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: 'machine_status',
    description: MACHINE_TOOL_ABOUT,
    parameters: z.object({}).strict(),
    async execute() {
      try { const rows = await machinesStatus(); return machinesText(rows) + '\n\n' + JSON.stringify(rows); }
      catch (error) { return { content: [{ type: 'text' as const, text: String(error instanceof Error ? error.message : error) }], isError: true }; }
    },
  });
  bb.agents.registerTool({
    name: 'tool_run',
    description: 'Code Mode: выполнить async JS, который вызывает инструменты каталога (await tools.call(имя, args), tools.search(q), tools.describe(имя)) и возвращает итог через return. Промежуточные данные не попадают в контекст; доступы те же, что у tool_call. Для цепочек из нескольких вызовов и фильтрации больших ответов.',
    parameters: z.object({ code: z.string().min(1).max(20_000) }).strict(),
    async execute(input: any, ctx: any) {
      try {
        const r = await doRun(await agentCaller(ctx), input.code, ctx.signal);
        return { content: [{ type: 'text' as const, text: JSON.stringify(r, null, 2) }], isError: !r.ok };
      } catch (error) {
        return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  });

  // Mount the three meta-tools only in projects that can see something beyond their own native MCP.
  let exposed = new Set<string>();
  // When each project started getting the catalog tools (this plugin run): a session started earlier does not have them.
  const exposedSince = new Map<string, number>();
  const recomputeExposure = () => {
    const next = new Set<string>();
    for (const s of sources.values()) {
      if (s.removedAt) continue;
      const p = policyOf(s.id);
      if (s.file === 'catalog') next.add(s.projectId);
      if (p.scope === 'shared' && !p.disabled) for (const g of p.grants) next.add(g.project);
    }
    for (const id of next) if (!exposedSince.has(id)) exposedSince.set(id, Date.now());
    for (const id of [...exposedSince.keys()]) if (!next.has(id)) exposedSince.delete(id);
    exposed = next;
  };
  bb.agents.configure((ctx: any) => {
    const on = exposed.has('*') || exposed.has(ctx.project.id);
    // machine_status: every conversation and schedule of this BB (С104); the rest — where the catalog has something.
    return on ? { tools: ['tool_search', 'catalog_search', 'tool_describe', 'tool_call', 'tool_run', 'machine_status'], skills: ['tool-catalog'] }
      : platformInstalled ? { tools: ['catalog_search', 'tool_describe', 'tool_call', 'machine_status'], skills: [] }
      : { tools: ['machine_status'], skills: [] };
  });
  bb.agents.contributeInstructions(() => 'Инструменты: вызывай напрямую то, что уже есть в сессии (MCP проекта, инструменты плагинов BB вроде image_generate). Чего нет — ищи в каталоге: `bb tools search <назначение>` → `bb tools describe <имя>` → `bb tools call <имя> --args \'{…}\'`; цепочку вызовов с большими промежуточными данными — `bb tools run --code \'…return итог\'` (Code Mode). Если в сессии есть tool_search (в Codex — catalog_search)/tool_describe/tool_call/tool_run — это тот же каталог. «Проектный: <проект>» работает только в своём проекте, «общий» — по выданному доступу. Вопрос о делах своей организации (как у нас принято, кто отвечает, где лежит документ, что решили, какой срок) — сначала найди в каталоге поиск знаний: `catalog_search знания` / `bb tools search знания`, затем его query.');

  bb.background.service('discovery', {
    async start(signal: AbortSignal) {
      await ready(); recomputeExposure();
      while (!signal.aborted) {
        try { await runDiscover(); recomputeExposure(); } catch (error) { bb.log.warn('tool-catalog discovery: ' + String(error)); }
        const minutes = Math.max(1, (await settings.get()).scanMinutes);
        try { await delay(minutes * 60_000, undefined, { signal }); } catch { break; }
      }
    },
  });
}
