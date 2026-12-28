import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import entry from './dist/host.js';

const h = entry.handlers ?? entry.experimental_handlers ?? entry;
const here = dirname(fileURLToPath(import.meta.url));
const VALUE = 'value-that-stays-here-1234567890';

async function place(t) {
  const home = await mkdtemp(join(tmpdir(), 'tc-home-')), had = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => { process.env.HOME = had; await rm(home, { recursive: true, force: true }); });
  const project = join(home, 'project'), keys = join(home, '.config/vallis/keys');
  await mkdir(join(project, '.bb'), { recursive: true });
  await mkdir(keys, { recursive: true, mode: 0o700 });
  await chmod(keys, 0o700);
  await writeFile(join(keys, 'demo.env'), `DEMO_KEY=${VALUE}\n`, { mode: 0o600 });
  const source = more => writeFile(join(project, '.bb/tool-sources.json'), JSON.stringify({ mcpServers: { demo: { type: 'cli', command: process.execPath,
    env: { GIVEN: '${DEMO_KEY}' }, tools: [{ name: 'run', argv: ['-e', 'const k=process.env.GIVEN||"";if(process.env.FAIL_DEMO){console.error("bad "+k);process.exit(3)}console.log(k.length+" "+k)'] }], ...more } } }));
  const call = () => h.call({ path: project, server: 'demo', file: 'catalog', tool: 'run', arguments: {}, maxBytes: 10000 }, {});
  return { home, project, keys, source, call };
}

test('a key file in the keys folder is read by its full path and from the home folder', async t => {
  const { keys, source, call } = await place(t);
  for (const envFile of [join(keys, 'demo.env'), '~/.config/vallis/keys/demo.env']) {
    await source({ envFile });
    const said = await call();
    assert.equal(said.isError, false);
    assert.ok(said.content[0].text.startsWith(`${VALUE.length} `));
    assert.ok(!JSON.stringify(said).includes(VALUE), 'the value itself is not shown');
  }
});

test('a file inside the project works as before', async t => {
  const { project, source, call } = await place(t);
  await writeFile(join(project, '.bb/demo.env'), 'DEMO_KEY=inside-the-project\n');
  await source({ envFile: '.bb/demo.env' });
  assert.ok((await call()).content[0].text.startsWith('18 '));
  await source({ envFile: '.bb/none.env' });
  await assert.rejects(call, /Нет файла/);
});

test('anything else outside the project is refused with the reason and without the value', async t => {
  const { home, keys, source, call } = await place(t);
  const refused = async (envFile, why) => { await source({ envFile }); await assert.rejects(call, e => why.test(e.message) && !e.message.includes(VALUE), String(why)); };
  await writeFile(join(home, 'other.env'), `DEMO_KEY=${VALUE}\n`, { mode: 0o600 });
  await refused(join(home, 'other.env'), /папке ключей/);
  await refused('../other.env', /папке ключей/);
  await refused(join(keys, '../../../other.env'), /папке ключей/);
  await symlink(join(home, 'other.env'), join(keys, 'link.env'));
  await refused(join(keys, 'link.env'), /за пределы/);
  await refused(join(keys, 'none.env'), /нет в папке/);
  await mkdir(join(keys, 'folder.env'), { mode: 0o700 });
  await refused(join(keys, 'folder.env'), /не обычный|не читается/);
  await link(join(home, 'other.env'), join(keys, 'second.env'));
  await refused(join(keys, 'second.env'), /не обычный/);
  await chmod(join(keys, 'demo.env'), 0o640);
  await refused(join(keys, 'demo.env'), /0600/);
  await chmod(join(keys, 'demo.env'), 0o600); await chmod(keys, 0o750);
  await refused(join(keys, 'demo.env'), /0700/);
});

test('the value stays out of the arguments, the errors and the description of the source', async t => {
  const { project, keys, source, call } = await place(t);
  await source({ envFile: join(keys, 'demo.env'), args: ['--key', '${DEMO_KEY}'] });
  await assert.rejects(call, e => /аргументом/.test(e.message) && !e.message.includes(VALUE));
  await source({ envFile: join(keys, 'demo.env'), env: { GIVEN: '${DEMO_KEY}', FAIL_DEMO: '1' } });
  const failed = await call();
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /bad •••/);
  assert.ok(!JSON.stringify(failed).includes(VALUE));
  assert.ok(!JSON.stringify(await h.scan({ path: project }, {})).includes(VALUE));
  await source({ type: undefined, tools: undefined, envFile: join(keys, 'demo.env'), command: process.execPath, args: ['-e', 'console.error(process.env.DEMO_KEY);process.exit(1)'] });
  await assert.rejects(h.list({ path: project, server: 'demo', file: 'catalog' }, {}), e => !e.message.includes(VALUE));
});
