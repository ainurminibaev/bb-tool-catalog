import test from 'node:test';
import assert from 'node:assert/strict';
import { access, callDecision, parseToolRef, search, sourceId, statusOf, classifyError, chatKey, chatMatches, parseChatGrant, conversationKey } from './policy.ts';
import { expand, truncateContent, transportOf, fingerprint } from './mcpconfig.ts';

const src = (over = {}) => ({ id: 'личный-помощник/google-sheets', projectId: 'P_OWNER', projectName: 'Личный помощник', hostId: 'H_TRU', hostName: 'Tru', path: '/x', server: 'google-sheets', file: 'mcp', transport: 'stdio', fingerprint: 'f1', listedFingerprint: 'f1', listedAt: Date.now(), firstSeenAt: 0, seenAt: 0, tools: [], ...over });
const read = { name: 'get_sheet_data', description: 'Get data from a sheet in a Google Spreadsheet', annotations: { readOnlyHint: true } };
const write = { name: 'update_cells', description: 'Update cells in a Google Spreadsheet' };
const caller = (projectId, via = 'agent', threadId = 'T1') => ({ projectId, threadId, via });

test('project-scoped source is visible only to its owner, grants ignored', () => {
  const p = { scope: 'project', grants: [{ project: 'P_OTHER', mode: 'all', by: 't', at: 0 }] };
  assert.equal(access(src(), p, caller('P_OWNER')), 'all');
  assert.equal(access(src(), p, caller('P_OTHER')), null);
});

test('shared source: grants, wildcard, thread restriction, disabled', () => {
  const p = { scope: 'shared', grants: [{ project: 'P_A', mode: 'read', by: 't', at: 0 }, { project: 'P_B', mode: 'all', threads: ['T9'], by: 't', at: 0 }] };
  assert.equal(access(src(), p, caller('P_A')), 'read');
  assert.equal(access(src(), p, caller('P_C')), null);
  assert.equal(access(src(), p, caller('P_B', 'agent', 'T1')), null);
  assert.equal(access(src(), p, caller('P_B', 'agent', 'T9')), 'all');
  assert.equal(access(src(), { scope: 'shared', grants: [{ project: '*', mode: 'read', by: 't', at: 0 }] }, caller('P_Z')), 'read');
  assert.equal(access(src(), { ...p, disabled: true }, caller('P_OWNER')), null);
});

test('grant by Telegram chat: owner only, whole group or one topic; no chat — closed', () => {
  const p = { scope: 'shared', grants: [
    { project: '*', mode: 'read', chats: ['owner'], by: 't', at: 0 },
    { project: '*', mode: 'read', chats: ['group:-1001'], by: 't', at: 0 },
    { project: '*', mode: 'read', chats: ['group:-1002:7'], by: 't', at: 0 }] };
  const at = chat => ({ projectId: 'P_DM', threadId: 'T5', via: 'agent', chat });
  assert.equal(access(src(), p, at('owner')), 'read');
  assert.equal(access(src(), p, at('person:42')), null, 'another person in the same DM project');
  assert.equal(access(src(), p, at(undefined)), null, 'bridge did not answer');
  assert.equal(access(src(), p, at('group:-1001:0')), 'read');
  assert.equal(access(src(), p, at('group:-1001:15')), 'read', 'every topic of a granted group');
  assert.equal(access(src(), p, at('group:-1002:7')), 'read');
  assert.equal(access(src(), p, at('group:-1002:8')), null, 'another topic');
  assert.equal(access(src(), p, at('group:-10011:0')), null, 'a group id is not a prefix match');
  assert.equal(chatKey({ kind: 'group', chatId: -1001, topicId: 0 }), 'group:-1001:0');
  assert.equal(chatKey({ kind: 'person', chatId: 42, topicId: 0 }), 'person:42');
  assert.equal(chatKey(null), undefined);
  assert.equal(parseChatGrant('group:-1001:7'), 'group:-1001:7');
  for (const bad of ['group:1001', 'person:x', 'all', 'owner;rm', '']) assert.equal(parseChatGrant(bad), null, bad);
  assert.equal(chatMatches('owner', 'owner'), true);
});

test('a source described in Russian is found by its description, tools in English', () => {
  const kb = src({ id: 'знания/knowledge-owner', server: 'knowledge-owner', projectName: 'Знания организации',
    info: { instructions: 'Поиск по знаниям организации: документы Диска, база знаний команды. Только чтение.' } });
  const query = { name: 'query', description: 'Search the knowledge base using a query document of lex/vec/hyde searches' };
  const other = { source: src(), tool: read };
  const hits = search([{ source: kb, tool: query }, other], 'знания документы', 5);
  assert.equal(hits[0]?.ref, 'знания/knowledge-owner.query');
  assert.equal(search([{ source: kb, tool: query }], 'документам', 5).length, 1, 'stems: документам ~ документы');
});

test('the bridge answer to conversationOf: owner, group topic, person; wrapped or as text; nothing else', () => {
  assert.equal(conversationKey({ kind: 'owner', chatId: 5550001, topicId: 0 }), 'owner');
  assert.equal(conversationKey({ kind: 'group', chatId: -1009990001, topicId: 556 }), 'group:-1009990001:556');
  assert.equal(conversationKey({ kind: 'group', chatId: -1009990001, topicId: 0 }), 'group:-1009990001:0');
  assert.equal(conversationKey({ kind: 'person', chatId: 4242, topicId: 0 }), 'person:4242');
  assert.equal(conversationKey('{"kind":"owner","chatId":5550001,"topicId":0}'), 'owner', 'CLI text');
  assert.equal(conversationKey({ ok: true, result: { kind: 'group', chatId: -1001, topicId: 7 } }), 'group:-1001:7', 'envelope');
  assert.equal(conversationKey('{"ok":true,"output":{"kind":"person","chatId":42,"topicId":0}}'), 'person:42');
  for (const bad of [null, 'null', '', 'x', { ok: false, error: {} }, { kind: 'channel', chatId: 1, topicId: 0 }, { kind: 'group', chatId: 'x', topicId: 0 }])
    assert.equal(conversationKey(bad), undefined, JSON.stringify(bad));
});

test('read-only grant allows readOnly tools only; readTools override; strict blocks CLI', () => {
  const p = { scope: 'shared', grants: [{ project: 'P_A', mode: 'read', by: 't', at: 0 }] };
  assert.equal(callDecision(src(), p, read, caller('P_A')).ok, true);
  assert.equal(callDecision(src(), p, write, caller('P_A')).ok, false);
  assert.equal(callDecision(src(), { ...p, readTools: ['update_cells'] }, write, caller('P_A')).ok, true);
  assert.equal(callDecision(src(), { ...p, strict: true }, read, caller('P_A', 'cli')).ok, false);
  assert.equal(callDecision(src(), { ...p, strict: true }, read, caller('P_A', 'agent')).ok, true);
  assert.equal(callDecision(src(), p, read, caller('P_X')).ok, false);
});

test('tool refs and ids', () => {
  assert.equal(sourceId('Личный помощник', 'google-sheets'), 'личный-помощник/google-sheets');
  assert.equal(sourceId('shop', 'yougile', 'UA'), 'shop/yougile@ua');
  assert.deepEqual(parseToolRef('личный-помощник/google-sheets.get_sheet_data'), { sourceId: 'личный-помощник/google-sheets', tool: 'get_sheet_data' });
  assert.equal(parseToolRef('nope'), null);
  assert.equal(parseToolRef('a/b.'), null);
});

test('russian purpose search finds English-described tools', () => {
  const s = src();
  const entries = [read, write, { name: 'list_events', description: 'List calendar events' }].map(tool => ({ source: s, tool }));
  const hits = search(entries, 'прочитать гугл таблицу', 5);
  assert.equal(hits[0].tool.name, 'get_sheet_data');
  assert.equal(search(entries, 'встречи календарь', 5)[0].tool.name, 'list_events');
  assert.equal(search(entries, 'погода', 5).length, 0);
});

test('status: offline, stale, auth, removed, ok', () => {
  const now = Date.now();
  assert.equal(statusOf(src(), true, now, 3600e3), 'ok');
  assert.equal(statusOf(src(), false, now, 3600e3), 'offline');
  assert.equal(statusOf(src({ listedAt: now - 7200e3 }), true, now, 3600e3), 'stale');
  assert.equal(statusOf(src({ fingerprint: 'f2' }), true, now, 3600e3), 'stale');
  assert.equal(statusOf(src({ lastError: 'x', errorKind: 'auth' }), true, now, 3600e3), 'auth');
  assert.equal(statusOf(src({ removedAt: now }), true, now, 3600e3), 'removed');
  assert.equal(statusOf(src({ listedAt: undefined }), true, now, 3600e3), 'unlisted');
  assert.equal(classifyError('invalid_grant: Token has been expired'), 'auth');
  assert.equal(classifyError('spawn ENOENT'), 'error');
});

test('config helpers', () => {
  assert.equal(expand('${A}-${B:-d}', { A: '1' }), '1-d');
  assert.equal(transportOf({ type: 'http', url: 'u' }), 'http');
  assert.equal(transportOf({ command: 'x' }), 'stdio');
  assert.notEqual(fingerprint({ command: 'a' }), fingerprint({ command: 'b' }));
  const big = [{ type: 'text', text: 'x'.repeat(5000) }];
  const t = truncateContent(big, 1000);
  assert.equal(t.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(t.content)) < 1100);
});

import { matchesFilter, translit, skeleton } from './policy.ts';
test('filter: russian, translit, project, tool, description', () => {
  const f = ['lidfly', 'Личный помощник', 'Tru', 'lidfly_list_sites', 'List sites of the account'];
  assert.ok(matchesFilter(f, 'лидфлай'));
  assert.ok(matchesFilter(f, 'lichnyy pomoschnik'));
  assert.ok(matchesFilter(f, 'помощник сайты'));
  assert.ok(matchesFilter(f, 'list_sites'));
  assert.ok(!matchesFilter(f, 'зенмани'));
  assert.ok(matchesFilter(['zenmoney', 'finance'], 'зенмани'));
  assert.ok(matchesFilter(['google-sheets', 'get_sheet_data'], 'гугл таблица'));
  assert.equal(translit('щука'), 'schuka');
  assert.equal(skeleton('google'), skeleton('гугл'));
});
test('search needs most words to match; stems', () => {
  const s = { id: 'p/lidfly', server: 'lidfly', projectName: 'p' };
  const e = [{ source: s, tool: { name: 'lidfly_list_sites', description: 'Список сайтов' } }, { source: s, tool: { name: 'lidfly_get_page', description: 'Получить страницу' } }];
  assert.equal(search(e, 'гугл таблица прочитать', 5).length, 0);
  assert.equal(search(e, 'лидфлай список сайтов', 5)[0].tool.name, 'lidfly_list_sites');
});
test('ranking: exact tool beats neighbours', () => {
  const s = { id: 'p/lidfly', server: 'lidfly', projectName: 'Личный помощник' };
  const e = [['lidfly_list_sites', 'Список сайтов пользователя.'], ['lidfly_list_lead_forms', 'Перечислить формы сайта'], ['lidfly_list_pages', 'Структура страниц сайта LidFly']].map(([name, description]) => ({ source: s, tool: { name, description } }));
  assert.equal(search(e, 'список сайтов лидфлай', 5)[0].tool.name, 'lidfly_list_sites');
  assert.equal(search(e, 'лиды', 5)[0].tool.name, 'lidfly_list_lead_forms');
});
import { readKind } from './policy.ts';
test('read/write: hint, manual, name, explicit write wins', () => {
  const P = { scope: 'project', grants: [] };
  assert.equal(readKind({ name: 'update_cells', annotations: { readOnlyHint: true } }, P), 'hint');
  assert.equal(readKind({ name: 'list_sheets' }, P), 'name');
  assert.equal(readKind({ name: 'lidfly_list_sites' }, P), 'name');
  assert.equal(readKind({ name: 'get_quota' }, P), 'name');
  assert.equal(readKind({ name: 'update_cells' }, P), null);
  assert.equal(readKind({ name: 'lidfly_delete_page' }, P), null);
  assert.equal(readKind({ name: 'list_and_delete', annotations: { destructiveHint: true } }, P), null);
  assert.equal(readKind({ name: 'get_x', annotations: { readOnlyHint: false } }, P), null);
  assert.equal(readKind({ name: 'add_expense' }, { ...P, readTools: ['add_expense'] }), 'manual');
});
import { buildArgv } from './mcpconfig.ts';
test('cli argv: no shell, declared params only, no option injection', () => {
  const t = { name: 'history', argv: ['chat.py', { opt: '--peer', param: 'chat' }, { opt: '--history', param: 'limit' }, { flag: '--no-media', param: 'noMedia' }, { param: 'q' }],
    inputSchema: { type: 'object', properties: { chat: { type: 'string', pattern: '^[^\\n]{1,200}$' }, limit: { type: 'integer' }, noMedia: { type: 'boolean' }, q: { type: 'string' } }, required: ['chat'] } };
  assert.deepEqual(buildArgv(t, { chat: 'example bot', limit: 5, noMedia: true }), ['chat.py', '--peer', 'example bot', '--history', '5', '--no-media']);
  assert.deepEqual(buildArgv(t, { chat: '-100123' }), ['chat.py', '--peer', '-100123']);
  assert.throws(() => buildArgv(t, { chat: 'x', q: '--rm' }), /«-»/);
  assert.throws(() => buildArgv(t, { chat: 'x', extra: 1 }), /Неизвестный/);
  assert.throws(() => buildArgv(t, {}), /Нужен параметр chat/);
  assert.throws(() => buildArgv(t, { chat: 'a\nb' }), /недопустимое/);
  assert.throws(() => buildArgv(t, { chat: 'x', limit: '5' }), /число/);
});
test('strict source: no CLI path, no writes from Code Mode', () => {
  const p = { scope: 'project', grants: [], strict: true };
  const send = { name: 'send', annotations: { readOnlyHint: false } };
  const hist = { name: 'history', annotations: { readOnlyHint: true } };
  assert.equal(callDecision(src(), p, hist, caller('P_OWNER', 'cli')).ok, false);
  assert.equal(callDecision(src(), p, hist, caller('P_OWNER', 'code')).ok, true);
  assert.equal(callDecision(src(), p, send, caller('P_OWNER', 'code')).ok, false);
  assert.equal(callDecision(src(), p, send, caller('P_OWNER', 'agent')).ok, true);
  assert.equal(callDecision(src(), p, hist, caller('P_OTHER', 'agent')).ok, false);
});
test('cli argv: repeated option values', () => {
  const t = { name: 'api', argv: ['api', { opt: '--method', param: 'method' }, { param: 'path' }, { opt: '-f', param: 'fields', each: true }],
    inputSchema: { type: 'object', properties: { method: { type: 'string', pattern: '^(POST|PATCH|PUT)$' }, path: { type: 'string' }, fields: { type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9_\\[\\]]+=' } } }, required: ['method', 'path'] } };
  assert.deepEqual(buildArgv(t, { method: 'POST', path: 'repos/a/b/issues', fields: ['title=x', 'body=y z'] }), ['api', '--method', 'POST', 'repos/a/b/issues', '-f', 'title=x', '-f', 'body=y z']);
  assert.throws(() => buildArgv(t, { method: 'DELETE', path: 'repos/a/b' }), /недопустимое/);
  assert.throws(() => buildArgv(t, { method: 'POST', path: 'x', fields: ['@/etc/passwd'] }), /недопустимый/);
});
import { toolDoc, docsMarkdown } from './policy.ts';
test('docs from tools/list: params, required first, example, nullable, returns', () => {
  const t = { name: 'get_sheet_data', description: 'Get data from a sheet.\n\nArgs:\n x', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', required: ['spreadsheet_id', 'sheet'], properties: {
      range: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null, description: 'A1 range' },
      spreadsheet_id: { type: 'string', title: 'Spreadsheet Id' }, sheet: { type: 'string' }, mode: { type: 'string', enum: ['FORMATTED', 'RAW'] }, limit: { type: 'integer' } } },
    outputSchema: { type: 'object', properties: { values: { type: 'array', items: { type: 'string' } } } } };
  const d = toolDoc(t, { scope: 'project', grants: [] });
  assert.equal(d.summary, 'Get data from a sheet.');
  assert.deepEqual(d.params.slice(0, 2).map(p => p.name), ['spreadsheet_id', 'sheet']);
  assert.deepEqual(d.example, { spreadsheet_id: '<spreadsheet_id>', sheet: '<sheet>' });
  assert.equal(d.params.find(p => p.name === 'range').type, 'строка');
  assert.equal(d.params.find(p => p.name === 'mode').values, 'FORMATTED | RAW');
  assert.match(d.returns, /values \(список/);
  assert.match(docsMarkdown({ id: 'x/y', what: 'w' }, [d]), /\| spreadsheet_id \| строка \| да \|/);
});
import { argsFromDescription } from './policy.ts';
test('docs: FastMCP Args block and Returns, enum-like patterns', () => {
  const desc = 'Get data.\n\n    Args:\n        spreadsheet_id: The ID of the spreadsheet\n            (found in the URL)\n        sheet: The name of the sheet\n\n    Returns:\n        Grid data structure\n';
  assert.deepEqual(argsFromDescription(desc), { spreadsheet_id: 'The ID of the spreadsheet (found in the URL)', sheet: 'The name of the sheet' });
  const d = toolDoc({ name: 'x', description: desc, inputSchema: { type: 'object', required: ['spreadsheet_id', 'method'], properties: { spreadsheet_id: { type: 'string', title: 'Spreadsheet Id' }, method: { type: 'string', pattern: '^(POST|PATCH|PUT)$' } } } }, { scope: 'project', grants: [] });
  assert.equal(d.params.find(p => p.name === 'spreadsheet_id').description, 'The ID of the spreadsheet (found in the URL)');
  assert.equal(d.example.method, 'POST');
  assert.equal(d.returns, 'Grid data structure');
});

test('share: opens nothing by itself, with --project only that project, --off drops grants, old grants stay', async () => {
  const { shareSource, shareHint } = await import('./policy.ts');
  const base = { scope: 'project', grants: [] };
  const grant = (project, mode = 'all') => ({ project, mode, by: 't', at: 0 });
  const shared = shareSource(base);
  assert.equal(shared.scope, 'shared');
  assert.deepEqual(shared.grants, []);
  assert.equal(access(src(), shared, caller('P_Z')), null);
  const one = shareSource(base, { grant: grant('P_A') });
  assert.deepEqual(one.grants.map(g => g.project), ['P_A']);
  assert.equal(access(src(), one, caller('P_A')), 'all');
  assert.equal(access(src(), one, caller('P_Z')), null);
  const again = shareSource({ scope: 'shared', grants: [grant('P_B', 'read')] }, { grant: grant('P_A') });
  assert.deepEqual(again.grants.map(g => g.project).sort(), ['P_A', 'P_B']);
  assert.deepEqual(shareSource(again, { off: true }), { ...again, scope: 'project', grants: [] });
  assert.deepEqual(base, { scope: 'project', grants: [] });
  const hint = shareHint('x/y');
  assert.doesNotMatch(hint, /затем bb tools grant/);
  assert.match(hint, /bb tools share x\/y --project <имя>/);
  assert.match(hint, /'\*'\) — только если владелец выбрал 1 или 2/);
});
