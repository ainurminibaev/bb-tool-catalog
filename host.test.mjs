import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import entry from './dist/host.js';

const here = dirname(fileURLToPath(import.meta.url));
const h = entry.handlers ?? entry.experimental_handlers ?? entry;

test('scan hides values; list and call run the MCP server on this host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-'));
  await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [join(here, 'test-fixtures/fake-mcp.mjs')], env: { TC_SECRET: 'super-secret-value' } } } }));
  await mkdir(join(dir, '.bb'));
  await writeFile(join(dir, '.bb/tool-sources.json'), JSON.stringify({ mcpServers: { web: { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer zzz' } } } }));
  await mkdir(join(dir, '.codex'));
  await writeFile(join(dir, '.codex/config.toml'), `[mcp_servers.fake]\ncommand = "x"\n[mcp_servers.only_codex]\nurl = "http://127.0.0.1:9/mcp"\nbearer_token_env_var = "TOK"\n`);
  const scan = await h.scan({ path: dir }, {});
  assert.equal(scan.servers.length, 3, JSON.stringify(scan));
  assert.deepEqual(scan.servers.find(s => s.server === 'fake').native.sort(), ['claude', 'codex']);
  assert.equal(scan.servers.find(s => s.server === 'fake').file, 'mcp');
  assert.deepEqual(scan.servers.find(s => s.server === 'only_codex').native, ['codex']);
  assert.deepEqual(scan.servers.find(s => s.server === 'web').native, []);
  assert.ok(!JSON.stringify(scan).includes('super-secret'));
  assert.ok(!JSON.stringify(scan).includes('zzz'));
  const listed = await h.list({ path: dir, server: 'fake', file: 'mcp' }, {});
  assert.deepEqual(listed.tools.map(t => t.name).sort(), ['big', 'echo_secret_name']);
  assert.equal(listed.tools.find(t => t.name === 'echo_secret_name').annotations.readOnlyHint, true);
  const r = await h.call({ path: dir, server: 'fake', file: 'mcp', tool: 'echo_secret_name', arguments: { key: 'TC_SECRET' }, maxBytes: 10000 }, {});
  assert.equal(r.content[0].text, 'has:TC_SECRET=yes');
  const big = await h.call({ path: dir, server: 'fake', file: 'mcp', tool: 'big', arguments: {}, maxBytes: 2000 }, {});
  assert.equal(big.truncated, true);
  await assert.rejects(h.list({ path: dir, server: 'missing', file: 'mcp' }, {}), /not configured/);
  await assert.rejects(h.scan({ path: 'relative' }, {}).then(s => { if (s.error) throw new Error(s.error); }), /absolute/);
  const empty = await h.scan({ path: join(dir, 'nope') }, {});
  assert.deepEqual(empty.servers, []);
  setTimeout(() => process.exit(0), 50).unref?.();
});
