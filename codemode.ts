// Code Mode: run an agent-written async JS snippet in a separate Node process with the permission model on
// (no file system, no child processes, no workers, empty environment). The snippet sees only `tools.search/
// describe/call`, each of which is answered by the plugin with the caller's normal access checks; the tool
// itself still runs on its owner host. Only the snippet's return value (bounded) goes back to the agent.
import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

const RUNNER = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
let seq = 0; const pending = new Map(); const logs = [];
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const rpc = (op, a) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); send({ type: 'rpc', id, op, ...a }); });
const tools = Object.freeze({
  call: (tool, args = {}) => rpc('call', { tool, args }),
  search: (query) => rpc('search', { query }),
  describe: (tool) => rpc('describe', { tool }),
});
const out = (...a) => { if (logs.length < 50) logs.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ').slice(0, 500)); };
const console = Object.freeze({ log: out, info: out, warn: out, error: out });
async function run(code) {
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const result = await new AsyncFunction('tools', 'console', code)(tools, console);
    if (result === undefined) throw new Error('Код ничего не вернул: заверши его return <итог>.');
    send({ type: 'done', result, logs });
  } catch (e) {
    const where = e && e.stack ? (String(e.stack).match(/<anonymous>:(\d+):(\d+)/) || []) : [];
    const msg = (e && e.name && e.name !== 'Error' ? e.name + ': ' : '') + String((e && e.message) || e);
    send({ type: 'error', error: (where[1] ? msg + ' (строка ' + (Number(where[1]) - 2) + ')' : msg).slice(0, 2000), logs });
  }
}
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'start') return void run(m.code);
  const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
  m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
});
`;

export type CodeModeHandlers = {
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  search(query: string): Promise<unknown>;
  describe(tool: string): Promise<unknown>;
};
export type CodeModeResult = { ok: boolean; result?: unknown; error?: string; logs: string[]; calls: { tool: string; ok: boolean }[]; truncated: boolean };

const nodeBinary = () => (/^node(\.exe)?$/.test(basename(process.execPath)) ? process.execPath : 'node');

export function runCode(code: string, handlers: CodeModeHandlers, opts: { timeoutMs?: number; maxCalls?: number; maxResultBytes?: number; signal?: AbortSignal } = {}): Promise<CodeModeResult> {
  const timeoutMs = opts.timeoutMs ?? 90_000, maxCalls = opts.maxCalls ?? 40, maxBytes = opts.maxResultBytes ?? 30_000;
  return new Promise(resolve => {
    const child = spawn(nodeBinary(), ['--permission', '--max-old-space-size=128', '-e', RUNNER], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    const calls: { tool: string; ok: boolean }[] = [];
    let settled = false, stderr = '';
    const finish = (r: Omit<CodeModeResult, 'calls' | 'truncated'> & { truncated?: boolean }) => {
      if (settled) return; settled = true; clearTimeout(timer); child.kill('SIGKILL');
      let truncated = !!r.truncated;
      let result = r.result;
      if (result !== undefined) {
        const json = JSON.stringify(result) ?? 'null';
        if (Buffer.byteLength(json) > maxBytes) { result = json.slice(0, maxBytes) + '…[обрезано]'; truncated = true; }
      }
      resolve({ ...r, result, calls, truncated });
    };
    const timer = setTimeout(() => finish({ ok: false, error: `Превышено время выполнения (${timeoutMs / 1000} с).`, logs: [] }), timeoutMs);
    opts.signal?.addEventListener('abort', () => finish({ ok: false, error: 'Вызов отменён.', logs: [] }));
    child.on('error', e => finish({ ok: false, error: 'Не удалось запустить Node: ' + e.message, logs: [] }));
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
    child.on('exit', () => finish({ ok: false, error: 'Процесс кода завершился без результата. ' + stderr.trim().slice(-600), logs: [] }));
    const reply = (o: object) => { if (!settled) child.stdin.write(JSON.stringify(o) + '\n'); };
    createInterface({ input: child.stdout }).on('line', async line => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      if (m.type === 'done') return finish({ ok: true, result: m.result, logs: m.logs ?? [] });
      if (m.type === 'error') return finish({ ok: false, error: m.error, logs: m.logs ?? [] });
      if (m.type !== 'rpc') return;
      try {
        if (m.op === 'call') {
          if (calls.length >= maxCalls) throw new Error(`Слишком много вызовов (лимит ${maxCalls}).`);
          const entry = { tool: String(m.tool), ok: false };
          calls.push(entry);
          const value = await handlers.call(String(m.tool), m.args && typeof m.args === 'object' ? m.args : {});
          entry.ok = true;
          reply({ id: m.id, result: value });
        } else if (m.op === 'search') reply({ id: m.id, result: await handlers.search(String(m.query)) });
        else if (m.op === 'describe') reply({ id: m.id, result: await handlers.describe(String(m.tool)) });
        else throw new Error('Неизвестная операция');
      } catch (e) { reply({ id: m.id, error: e instanceof Error ? e.message : String(e) }); }
    });
    child.stdin.write(JSON.stringify({ type: 'start', code }) + '\n');
  });
}

/** Turn an MCP tool result into a plain value for code: structured content, else JSON text, else text. Errors throw. */
export function toValue(r: { content: any[]; structuredContent?: unknown; isError: boolean }) {
  const text = (r.content ?? []).filter(p => p?.type === 'text').map(p => p.text).join('\n');
  if (r.isError) throw new Error(text.slice(0, 1000) || 'Инструмент вернул ошибку');
  if (r.structuredContent !== undefined) {
    const sc: any = r.structuredContent;
    // FastMCP wraps non-object returns as { result: … }; hand code the value itself.
    return sc && typeof sc === 'object' && !Array.isArray(sc) && Object.keys(sc).length === 1 && 'result' in sc ? sc.result : sc;
  }
  try { return JSON.parse(text); } catch { return text; }
}
