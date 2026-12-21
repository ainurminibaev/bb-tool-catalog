// Pure catalog logic: identities, access decisions, search. No I/O — unit-tested in policy.test.mjs.

export type Tool = { name: string; description?: string; inputSchema?: unknown; outputSchema?: unknown; annotations?: Record<string, unknown> };
export type Source = {
  id: string; projectId: string; projectName: string; hostId: string; hostName: string; path: string;
  server: string; file: 'mcp' | 'catalog' | 'codex' | 'bbplugin'; locks?: { shareable?: boolean; strict?: boolean }; native?: ('claude' | 'codex')[]; transport: string; fingerprint: string;
  tools?: Tool[]; toolsHash?: string; docsUpdatedAt?: number; info?: { name?: string; title?: string; version?: string; instructions?: string; card?: { underlying?: string; allowed?: string[]; forbidden?: string[]; extend?: string } }; listedFingerprint?: string; listedAt?: number; lastError?: string; errorKind?: 'auth' | 'error';
  firstSeenAt: number; seenAt: number; removedAt?: number;
};
export type Grant = { project: string; mode: 'read' | 'all'; threads?: string[]; chats?: string[]; by: string; at: number };
/** scope=project: only the owning project, grants impossible. scope=shared: owner + listed grants. */
export type Policy = { scope: 'project' | 'shared'; grants: Grant[]; strict?: boolean; disabled?: boolean; readTools?: string[]; updatedBy?: string; updatedAt?: number };
export type Caller = { projectId: string; threadId?: string; via: 'agent' | 'cli' | 'code'; chat?: string };

/**
 * The Telegram conversation of a thread, as the bridge's conversationOf reports it (the thread or its parent):
 * "owner" — the owner's own chat with the bot; "group:<chat>:<topic>" (topic 0 — General or no topics);
 * "person:<id>" — one person's private chat. Undefined — not a Telegram conversation.
 */
export function chatKey(c: { kind: string; chatId: number; topicId?: number } | null | undefined): string | undefined {
  if (!c) return undefined;
  if (c.kind === 'owner') return 'owner';
  if (c.kind === 'group') return `group:${c.chatId}:${c.topicId ?? 0}`;
  if (c.kind === 'person') return `person:${c.chatId}`;
  return undefined;
}

/**
 * The bridge's answer to conversationOf, however it arrives: the object itself ({kind, chatId, topicId}), wrapped by
 * an RPC envelope ({ok, result|output|value|data}), or as JSON text. Anything else — no chat.
 */
export function conversationKey(answer: unknown): string | undefined {
  let v: any = answer;
  for (let i = 0; i < 3; i++) {
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return undefined; } continue; }
    if (v && typeof v === 'object' && !('kind' in v)) {
      if (v.ok === false) return undefined;
      const inner = v.result ?? v.output ?? v.value ?? v.data;
      if (inner === undefined) return undefined;
      v = inner; continue;
    }
    break;
  }
  if (!v || typeof v !== 'object' || !['owner', 'group', 'person'].includes(v.kind)) return undefined;
  const chatId = Number(v.chatId), topicId = Number(v.topicId ?? 0);
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(topicId)) return undefined;
  return chatKey({ kind: v.kind, chatId, topicId });
}

/** A grant names "owner", "person:<id>", a whole group "group:<chat>" or one topic "group:<chat>:<topic>". */
export function parseChatGrant(text: string): string | null {
  const t = text.trim();
  return /^(owner|person:\d+|group:-\d+(:\d+)?)$/.test(t) ? t : null;
}

export function chatMatches(grant: string, caller?: string): boolean {
  if (!caller) return false;
  if (grant === caller) return true;
  return /^group:-\d+$/.test(grant) && caller.startsWith(grant + ':');
}
export type Status = 'ok' | 'offline' | 'stale' | 'auth' | 'error' | 'removed' | 'unlisted';

export const DEFAULT_POLICY: Policy = { scope: 'project', grants: [] };

/** One grant per project and chat: a new one replaces the old one for the same pair. */
export function withGrant(policy: Policy, grant: Grant): Policy {
  const same = (x: Grant) => x.project === grant.project && (x.chats?.[0] ?? '') === (grant.chats?.[0] ?? '');
  return { ...policy, grants: [...policy.grants.filter(x => !same(x)), grant] };
}

/**
 * bb tools share. Sharing itself opens nothing: a shared source with no grants is still seen by its own project only.
 * With a grant (share --project …) the source opens to exactly that project in the same save — there is no moment
 * when it is wider than asked. --off: back to the project, every grant dropped. Grants given earlier stay.
 */
export function shareSource(policy: Policy, opts: { off?: boolean; grant?: Grant } = {}): Policy {
  if (opts.off) return { ...policy, scope: 'project', grants: [] };
  const shared: Policy = { ...policy, scope: 'shared', grants: [...policy.grants] };
  return opts.grant ? withGrant(shared, opts.grant) : shared;
}

/** The owner's choice for a new source, as one command per answer — '*' only when the owner chose "all". */
export function shareHint(id = '<id>'): string {
  return `По ответу владельца — одной командой, источник откроется сразу только тем, кого выбрали: ` +
    `1) bb tools share ${id} --project '*' --read-only; 2) bb tools share ${id} --project '*' --all; ` +
    `3) bb tools share ${id} --project <имя> [--read-only|--all] — для каждого выбранного проекта; 4) ничего не делать. ` +
    `Всем ('*') — только если владелец выбрал 1 или 2.`;
}

export function slug(text: string): string {
  const s = text.toLowerCase().normalize('NFC').replace(/[^a-z0-9а-яё_-]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'x';
}

export function sourceId(projectName: string, server: string, hostSuffix?: string) {
  return `${slug(projectName)}/${slug(server)}${hostSuffix ? '@' + slug(hostSuffix) : ''}`;
}

export function parseToolRef(ref: string): { sourceId: string; tool: string } | null {
  const slash = ref.indexOf('/');
  const dot = slash < 0 ? -1 : ref.indexOf('.', slash);
  if (slash < 1 || dot < 0 || dot === ref.length - 1) return null;
  return { sourceId: ref.slice(0, dot), tool: ref.slice(dot + 1) };
}

/** What the caller may do with this source: null (invisible), 'read' or 'all'. */
export function access(source: Source, policy: Policy, caller: Caller): 'read' | 'all' | null {
  if (policy.disabled) return null;
  if (source.file === 'bbplugin') return 'read';
  if (source.projectId === caller.projectId) return 'all';
  if (policy.scope !== 'shared') return null;
  let best: 'read' | 'all' | null = null;
  for (const g of policy.grants) {
    if (g.project !== '*' && g.project !== caller.projectId) continue;
    if (g.threads?.length && (!caller.threadId || !g.threads.includes(caller.threadId))) continue;
    if (g.chats?.length && !g.chats.some(c => chatMatches(c, caller.chat))) continue;
    if (g.mode === 'all') return 'all';
    best = 'read';
  }
  return best;
}

const READ_VERBS = /^(get|list|read|search|find|fetch|query|describe|show|count|check|lookup|resolve|view|export|download|inspect|preview|validate|lint|status|info|whoami|subscription_status)(_|$)|_(get|list|read|search|find|status|info)$/i;

/**
 * How we know a tool only reads: the server says so (readOnlyHint), the owner marked it (read-tools),
 * or — when the server says nothing — its name starts with a reading verb (get_, list_, search_…).
 * An explicit readOnlyHint:false or destructiveHint:true always means "changes data".
 */
export function readKind(tool: Tool, policy: Policy): 'hint' | 'manual' | 'name' | null {
  if (policy.readTools?.includes(tool.name)) return 'manual';
  const a = tool.annotations ?? {};
  if (a.readOnlyHint === true) return 'hint';
  if (a.readOnlyHint === false || a.destructiveHint === true) return null;
  const bare = tool.name.replace(/^[a-z0-9]+_(?=(get|list|read|search|find|fetch|query|describe|show|count|check|preview|inspect|validate|lint|lookup)_)/i, '');
  return READ_VERBS.test(bare) ? 'name' : null;
}

export function isReadOnly(tool: Tool, policy: Policy) { return readKind(tool, policy) !== null; }

/** Decision for a concrete call, returning a Russian reason on refusal. */
export function callDecision(source: Source, policy: Policy, tool: Tool, caller: Caller): { ok: true } | { ok: false; reason: string } {
  const level = access(source, policy, caller);
  if (!level) return { ok: false, reason: 'Нет доступа: инструмент не разрешён этому проекту/треду.' };
  if (caller.via === 'cli' && policy.strict)
    return { ok: false, reason: 'Источник строгий: вызов разрешён только через инструмент агента tool_call, не через bb tools.' };
  if (caller.via === 'code' && policy.strict && !isReadOnly(tool, policy))
    return { ok: false, reason: 'Изменения через строгий источник — только отдельным вызовом tool_call по прямому поручению, не из Code Mode.' };
  if (level === 'read' && !isReadOnly(tool, policy))
    return { ok: false, reason: 'Доступ только на чтение, а этот инструмент не помечен как читающий.' };
  return { ok: true };
}

export function statusOf(source: Source, hostConnected: boolean, now: number, staleMs: number): Status {
  if (source.removedAt) return 'removed';
  if (!hostConnected) return 'offline';
  if (!source.listedAt) return source.lastError ? (source.errorKind ?? 'error') : 'unlisted';
  if (source.lastError) return source.errorKind === 'auth' ? 'auth' : 'stale';
  if (source.listedFingerprint !== source.fingerprint || now - source.listedAt > staleMs) return 'stale';
  return 'ok';
}

export function classifyError(message: string): 'auth' | 'error' {
  return /\b(401|403)\b|unauthori[sz]ed|invalid_grant|token (has )?expired|re-?auth|forbidden|login required|credentials/i.test(message) ? 'auth' : 'error';
}

// Russian purpose words → English terms common in MCP tool names/descriptions.
const SYNONYMS: [RegExp, string[]][] = [
  [/^таблиц|^спредш|^эксел/, ['sheet', 'spreadsheet']], [/^лист/, ['sheet']], [/^ячейк/, ['cell', 'range']],
  [/^чит|^прочит|^чтени|^получ|^посмотр|^показ/, ['get', 'read', 'list']],
  [/^запис|^обнов|^измен|^правк|^добав/, ['update', 'write', 'append', 'add']], [/^созд/, ['create', 'new']],
  [/^удал/, ['delete', 'remove']], [/^найт|^поиск|^искат|^ищ/, ['search', 'find']], [/^спис/, ['list']],
  [/^документ|^док$/, ['doc', 'document']], [/^диск|^драйв/, ['drive']], [/^файл/, ['file']], [/^папк/, ['folder']],
  [/^календар|^событи/, ['calendar', 'event']], [/^почт|^письм|^email|^мейл/, ['mail', 'gmail', 'email', 'message']],
  [/^задач/, ['task', 'issue']], [/^встреч|^брон|^переговор|^комнат/, ['meeting', 'reservation', 'room', 'schedule']],
  [/^трат|^расход|^финанс|^транзакц|^операц/, ['transaction', 'expense', 'finance']], [/^доход/, ['income']],
  [/^сч[её]т/, ['account']], [/^категор/, ['category']], [/^реклам|^кампан/, ['ads', 'campaign']],
  [/^сайт/, ['site']], [/^страниц/, ['page']], [/^лид(ы|ов|а|ам|ами|ах|у)?$|^заявк/, ['lead']], [/^коммент/, ['comment']], [/^доступ|^подел/, ['share', 'permission']],
  [/^презентац|^слайд/, ['slides', 'presentation']], [/^гугл/, ['google']], [/^телеграм|^телега|^тг$/, ['telegram']], [/^переписк|^сообщени|^чат/, ['chat', 'message', 'history', 'dialog']],
  [/^картин|^изображ|^фото|^рисун|^иконк/, ['image', 'picture', 'photo']], [/^сгенер|^генер|^нарис/, ['generate', 'create']],
  [/^распозн|^расшифр|^транскр/, ['transcri', 'speech', 'audio']], [/^голос|^аудио|^запис(ь|и|ей)$/, ['voice', 'audio', 'recording']],
  [/^брауз|^вкладк/, ['browser', 'tab', 'page']], [/^отправ|^напис|^послат/, ['send', 'post', 'message']], [/^баз(а|у|е|ы)$|^знани/, ['knowledge', 'kb']],
  [/^мак$|^макбук/, ['mac']], [/^экран|^скриншот/, ['screen', 'screenshot']], [/^напомин|^расписан/, ['schedule', 'reminder']], [/^данн/, ['data', 'values']],
];

const CYR: Record<string, string> = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya' };
/** Cyrillic → Latin, so «лидфлай», «гугл», «зенмани» meet lidfly, google, zenmoney. */
export function translit(text: string) { return text.toLowerCase().replace(/[а-яё]/g, c => CYR[c] ?? c); }
/** Consonant skeleton for loose matching across spellings: lidflay/lidfly → ldfl, gugl/google → ggl. */
export function skeleton(text: string) { return translit(text).replace(/[^a-z0-9]+/g, ' ').replace(/[aeiouy]/g, '').replace(/(.)\1+/g, '$1').replace(/w/g, 'v').replace(/x/g, 'ks').trim(); }

export function queryTerms(query: string): string[][] {
  return query.toLowerCase().split(/[^a-z0-9а-яё_]+/).filter(w => w.length > 1).map(word => {
    const alts = new Set([word, translit(word)]);
    if (/[а-яё]/.test(word) && word.length > 5) alts.add(word.slice(0, Math.max(4, word.length - 2))); // crude stem: сайтов → сайт
    for (const [re, en] of SYNONYMS) if (re.test(word)) en.forEach(e => alts.add(e));
    return [...alts];
  });
}

/** Does one query word (with its alternatives) occur in a text? 2 = exact/translit/synonym, 1 = loose (skeleton). */
export function wordScore(alts: string[], text: string, textLatin = translit(text), textSkel = skeleton(text)) {
  if (alts.some(a => text.includes(a) || textLatin.includes(a))) return 2;
  return alts.some(a => { const k = skeleton(a).replace(/ /g, ''); return k.length >= 3 && textSkel.replace(/ /g, '').includes(k); }) ? 1 : 0;
}

/** Filter for the registry page: every word must match somewhere in the given fields. */
export function matchesFilter(fields: string[], query: string) {
  const terms = queryTerms(query);
  if (!terms.length) return true;
  const text = fields.join(' ').toLowerCase();
  const latin = translit(text), skel = skeleton(text);
  return terms.every(alts => wordScore(alts, text, latin, skel) > 0);
}

export type Hit = { ref: string; source: Source; tool: Tool; score: number };

export function search(entries: { source: Source; tool: Tool }[], query: string, limit: number): Hit[] {
  const terms = queryTerms(query);
  const hits: Hit[] = [];
  for (const { source, tool } of entries) {
    const name = tool.name.toLowerCase();
    const where = `${source.server} ${source.projectName}`.toLowerCase();
    const desc = (tool.description ?? '').toLowerCase();
    // What the source is, in the owner's words (description in the catalog file) or the server's: «знания организации».
    const about = String(source.info?.instructions ?? '').slice(0, 600).toLowerCase();
    let score = 0, matched = 0;
    for (const alts of terms) {
      let best = 0;
      for (const a of alts) best = Math.max(best, name.includes(a) ? 3 : where.includes(a) || translit(where).includes(a) ? 2 : desc.includes(a) ? 1 : 0);
      if (!best && wordScore(alts, where) === 1) best = 2;
      else if (!best && wordScore(alts, name) === 1) best = 1;
      else if (!best && about && (alts.some(x => about.includes(x)) || wordScore(alts, about) === 1)) best = 1;
      if (best) matched++;
      score += best;
    }
    if (!terms.length) score = 1, matched = 1;
    if (!matched || (terms.length >= 2 && matched < terms.length - 1)) continue;
    hits.push({ ref: `${source.id}.${tool.name}`, source, tool, score: score + matched * 2 });
  }
  return hits.sort((a, b) => b.score - a.score || a.tool.name.length - b.tool.name.length || a.ref.localeCompare(b.ref)).slice(0, limit);
}


// ---------- documentation generated from tools/list ----------
export type ParamDoc = { name: string; type: string; required: boolean; description: string; values?: string; example: unknown };
export type ToolDoc = { name: string; summary: string; description: string; readOnly: boolean; how: string; params: ParamDoc[]; example: Record<string, unknown>; returns: string; notes: string[] };

function plain(schema: any): any {
  if (!schema || typeof schema !== 'object') return {};
  const alt = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alt)) { const s = alt.find((x: any) => x && x.type !== 'null'); return { ...plain(s), description: schema.description ?? s?.description, default: schema.default ?? s?.default, title: schema.title }; }
  if (Array.isArray(schema.type)) return { ...schema, type: schema.type.find((t: string) => t !== 'null') ?? 'string' };
  return schema;
}
function typeName(s: any): string {
  if (s.enum) return 'одно из значений';
  if (s.type === 'array') return `список (${typeName(plain(s.items ?? {}))})`;
  return ({ string: 'строка', integer: 'целое', number: 'число', boolean: 'да/нет', object: 'объект' } as Record<string, string>)[s.type] ?? (s.type ? String(s.type) : 'любое');
}
export function sampleValue(name: string, raw: any): unknown {
  const s = plain(raw);
  if (s.examples?.length) return s.examples[0];
  if (s.default !== undefined && s.default !== null) return s.default;
  if (s.enum?.length) return s.enum[0];
  const alt = typeof s.pattern === 'string' && s.pattern.match(/^\^\(([A-Za-z0-9_|]+)\)\$$/);
  if (alt) return alt[1]!.split('|')[0];
  if (s.type === 'boolean') return true;
  if (s.type === 'integer' || s.type === 'number') return /limit|count|max|size/i.test(name) ? 10 : 1;
  if (s.type === 'array') return [sampleValue(name, s.items ?? { type: 'string' })];
  if (s.type === 'object') return {};
  if (s.format === 'date' || /date|since|until|from$|^to$/i.test(name)) return '2026-11-24';
  if (s.format === 'uri' || /url|link/i.test(name)) return 'https://example.com';
  if (/email/i.test(name)) return 'user@example.com';
  if (/(^|_)id$|Id$/.test(name)) return `<${name}>`;
  return `<${name}>`;
}
/** FastMCP-style docstrings keep field meanings in an "Args:" block: name: text (with indented continuation lines). */
export function argsFromDescription(text: string): Record<string, string> {
  const block = text.match(/\n\s*(?:Args|Arguments|Parameters):\s*\n([\s\S]*?)(?:\n\s*(?:Returns?|Raises|Example)s?:|$)/i)?.[1];
  if (!block) return {};
  const out: Record<string, string> = {};
  let current = '';
  for (const line of block.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:\s*(.*)$/);
    if (m) { current = m[1]!; out[current] = m[2]!.trim(); }
    else if (current && line.trim()) out[current] += ' ' + line.trim();
  }
  return out;
}

export function toolDoc(tool: Tool, policy: Policy): ToolDoc {
  const schema = plain(tool.inputSchema ?? {});
  const fromDoc = argsFromDescription(String(tool.description ?? ''));
  const required = new Set<string>(schema.required ?? []);
  const params: ParamDoc[] = Object.entries<any>(schema.properties ?? {}).map(([name, rawSpec]) => {
    const s = plain(rawSpec);
    const values = s.enum ? s.enum.join(' | ') : s.pattern ? `шаблон ${s.pattern}` : s.maxLength ? `до ${s.maxLength} символов` : undefined;
    const own = String(s.description ?? '').trim();
    return { name, type: typeName(s), required: required.has(name), description: (own || fromDoc[name] || String(s.title ?? '')).trim().slice(0, 400), ...(values ? { values } : {}), example: sampleValue(name, rawSpec) };
  }).sort((a, b) => Number(b.required) - Number(a.required));
  const example = Object.fromEntries(params.filter(p => p.required).map(p => [p.name, p.example]));
  const out = plain(tool.outputSchema ?? {});
  const returnsText = String(tool.description ?? '').match(/\n\s*Returns?:\s*\n?([\s\S]*?)(?:\n\s*\n|$)/i)?.[1]?.replace(/\s+/g, ' ').trim();
  const returns = out.properties ? `Объект: ${Object.entries<any>(out.properties).slice(0, 12).map(([k, v]) => `${k} (${typeName(plain(v))})`).join(', ')}` : returnsText ? returnsText.slice(0, 300) : 'Текст или JSON — сервер не описал формат ответа.';
  const kind = readKind(tool, policy);
  const a = tool.annotations ?? {};
  const notes = [a.destructiveHint === true ? 'Может удалять или необратимо менять данные.' : '', a.idempotentHint === true ? 'Повторный вызов безопасен (идемпотентен).' : '', a.openWorldHint === true ? 'Обращается во внешний сервис.' : ''].filter(Boolean);
  const description = String(tool.description ?? '').trim();
  return { name: tool.name, summary: description.split(/\n\s*\n|\n\s*(Args|Returns):/)[0]!.replace(/\s+/g, ' ').trim().slice(0, 300), description: description.slice(0, 4000),
    readOnly: kind !== null, how: kind === 'hint' ? 'сервер пометил как чтение' : kind === 'name' ? 'чтение — по названию' : kind === 'manual' ? 'отмечен читающим вручную' : 'может менять данные',
    params, example, returns, notes };
}
export function docsMarkdown(head: { id: string; what: string; underlying?: string; allowed?: string[]; forbidden?: string[]; extend?: string }, docs: ToolDoc[]): string {
  const lines = [`# ${head.id}`, '', head.what, ''];
  if (head.underlying) lines.push(`**Что это:** ${head.underlying}`, '');
  if (head.allowed?.length) lines.push('**Можно:**', ...head.allowed.map(x => `- ${x}`), '');
  if (head.forbidden?.length) lines.push('**Нельзя:**', ...head.forbidden.map(x => `- ${x}`), '');
  if (head.extend) lines.push(`**Расширить:** ${head.extend}`, '');
  for (const d of docs) {
    lines.push(`## ${d.name} — ${d.readOnly ? 'чтение' : 'запись'}`, '', d.summary || '—', '');
    if (d.params.length) {
      lines.push('| Поле | Тип | Обяз. | Описание | Значения |', '|---|---|---|---|---|');
      for (const p of d.params) lines.push(`| ${p.name} | ${p.type} | ${p.required ? 'да' : ''} | ${p.description.replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 200)} | ${(p.values ?? '').replace(/\|/g, '/')} |`);
      lines.push('');
    } else lines.push('Без параметров.', '');
    lines.push(`Пример: \`${JSON.stringify(d.example)}\``, '', `Ответ: ${d.returns}`, '');
    if (d.notes.length) lines.push(...d.notes.map(n => `> ${n}`), '');
  }
  return lines.join('\n');
}
