import test from 'node:test';
import assert from 'node:assert/strict';
import { runCode, toValue } from './codemode.ts';

const calls = [];
const handlers = {
  call: async (tool, args) => { calls.push(tool); if (tool === 'deny') throw new Error('Нет доступа'); return { rows: Array.from({ length: 1000 }, (_, i) => ({ i, v: args.k })) }; },
  search: async q => `found:${q}`,
  describe: async t => ({ tool: t }),
};

test('chains calls and returns only the result', async () => {
  const r = await runCode('const a = await tools.call("x", {k: 1}); const b = await tools.call("y", {k: 2}); return a.rows.length + b.rows.length;', handlers);
  assert.deepEqual([r.ok, r.result, r.calls.length], [true, 2000, 2]);
});
test('access errors surface inside code', async () => {
  const r = await runCode('try { await tools.call("deny") } catch (e) { return "caught:" + e.message }', handlers);
  assert.equal(r.result, 'caught:Нет доступа');
});
test('no file system, no env, no child processes', async () => {
  const fsr = await runCode('const fs = require("fs"); return fs.readFileSync("/etc/hostname","utf8")', handlers);
  assert.equal(fsr.ok, false);
  const p = await runCode('return typeof process', handlers);
  assert.equal(p.ok, true);
  const env = await runCode('return Object.keys(process.env).filter(k => !["PWD","SHLVL","_"].includes(k)).length', handlers);
  assert.equal(env.result, 0);
  const cp = await runCode('return require("child_process").execSync("id").toString()', handlers);
  assert.equal(cp.ok, false);
});
test('missing return and syntax errors are failures, not empty success', async () => {
  assert.equal((await runCode('await tools.search("a")', handlers)).ok, false);
  assert.equal((await runCode('return (', handlers)).ok, false);
});
test('call limit, timeout and result bound', async () => {
  assert.equal((await runCode('for (let i=0;i<50;i++) await tools.call("x",{}); return 1', handlers, { maxCalls: 5 })).ok, false);
  assert.equal((await runCode('while(true){}', handlers, { timeoutMs: 1500 })).ok, false);
  const big = await runCode('return "z".repeat(100000)', handlers, { maxResultBytes: 1000 });
  assert.equal(big.truncated, true);
});
test('toValue', () => {
  assert.deepEqual(toValue({ content: [{ type: 'text', text: '{"a":1}' }], isError: false }), { a: 1 });
  assert.throws(() => toValue({ content: [{ type: 'text', text: 'bad' }], isError: true }), /bad/);
});
test('unwraps FastMCP {result} and gives clean errors', async () => {
  assert.deepEqual(toValue({ content: [], structuredContent: { result: ['a', 'b'] }, isError: false }), ['a', 'b']);
  assert.deepEqual(toValue({ content: [], structuredContent: { result: 1, total: 2 }, isError: false }), { result: 1, total: 2 });
  const r = await runCode('\nawait tools.call("deny")', handlers);
  assert.ok(!/\[eval\]|at /.test(r.error), r.error);
  assert.match(r.error, /Нет доступа/);
});
