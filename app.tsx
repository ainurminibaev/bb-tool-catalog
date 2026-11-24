import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { definePluginApp, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './contract';
import { matchesFilter, search } from './policy';

type ParamDoc = { name: string; type: string; required: boolean; description: string; values?: string; example: unknown };
type ToolDoc = { name: string; summary: string; readOnly: boolean; how: string; params: ParamDoc[]; example: Record<string, unknown>; returns: string; notes: string[] };
type ToolRow = { name: string; summary: string; readOnly: boolean; readHow?: 'hint' | 'manual' | 'name' | null };
type Source = {
  id: string; project: string; host: string; server: string; file: string; transport: string; about: string; version: string | null; kind: 'mcp' | 'cli' | 'bbplugin'; locked: boolean; card?: { underlying: string; allowed: string[]; forbidden: string[]; extend: string } | null;
  scope: 'project' | 'shared'; status: string; tools: ToolRow[]; toolCount: number; reads: number; listedAt: number | null; lastError: string | null;
  grants: { project: string; projectName: string; mode: 'read' | 'all'; threads: string[] | null }[]; strict: boolean; disabled: boolean;
  registeredBy: { project: string; host: string; file: string };
};
type Registry = { hosts: { id: string; name: string; connected: boolean }[]; sources: Source[]; checkedAt: number };
type View = { kind: 'type'; type: 'mcp' | 'cli' | 'bbplugin' } | { kind: 'all' } | { kind: 'scope'; scope: 'shared' | 'project' } | { kind: 'project'; name: string } | { kind: 'host'; name: string } | { kind: 'attention' };

const PANEL = 'tool-catalog';
const PATHS: Record<string, string> = {
  Wrench: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z',
  Search: 'M21 21l-4.3-4.3M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z',
  RefreshCw: 'M21 12a9 9 0 0 0-15-6.7L3 8M3 3v5h5M3 12a9 9 0 0 0 15 6.7L21 16M21 21v-5h-5',
  X: 'M18 6L6 18M6 6l12 12',
  CircleCheck: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 12.5l2.5 2.5 4.5-5',
  TriangleAlert: 'M10.3 3.9L2.4 17.5A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
  OctagonAlert: 'M7.9 2h8.2L22 7.9v8.2L16.1 22H7.9L2 16.1V7.9zM12 8v4M12 16h.01',
  CircleDashed: 'M12 3a9 9 0 0 1 0 18a9 9 0 0 1 0-18',
  WifiOff: 'M2 2l20 20M8.5 16.4a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 5.2-2.8M19 12.9a10 10 0 0 0-2.3-1.6M2 8.8a15 15 0 0 1 4.2-2.6M22 8.8A15 15 0 0 0 10.7 5.1M12 20h.01',
  Copy: 'M10 8h10a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H10a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1zM5 16H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v1',
};
function Icon({ name, className, style }: { name: string; className?: string; style?: CSSProperties }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} style={style} aria-hidden="true"><path d={PATHS[name] ?? PATHS.CircleDashed}/></svg>;
}
const NavIcon = ({ className }: { className?: string }) => <Icon name="Wrench" className={className}/>;

const STATUS: Record<string, { label: string; icon: string; text: string; explain: (s: Source) => string }> = {
  ok: { label: 'Работает', icon: 'CircleCheck', text: 'text-emerald-600 dark:text-emerald-400', explain: s => `Сервер отвечает, список инструментов сверен ${ago(s.listedAt)}.` },
  offline: { label: 'Офлайн', icon: 'WifiOff', text: 'text-muted-foreground', explain: s => `Машина «${shortHost(s.host)}» не на связи — вызвать нельзя, показан последний известный список.` },
  stale: { label: 'Устарело', icon: 'TriangleAlert', text: 'text-amber-600 dark:text-amber-400', explain: s => s.lastError ? 'Последняя сверка не удалась, показан прежний список.' : 'Конфиг изменился или сверка давняя — обновится автоматически.' },
  auth: { label: 'Нужен вход', icon: 'OctagonAlert', text: 'text-red-600 dark:text-red-400', explain: () => 'Сервер просит заново войти в аккаунт: истёк токен или доступ отозван.' },
  error: { label: 'Не запускается', icon: 'OctagonAlert', text: 'text-red-600 dark:text-red-400', explain: () => 'Сервер не стартует на этой машине — ниже текст ошибки.' },
  removed: { label: 'Удалён', icon: 'CircleDashed', text: 'text-muted-foreground', explain: () => 'Сервер убран из конфига проекта; запись исчезнет через неделю.' },
  unlisted: { label: 'Проверяется', icon: 'CircleDashed', text: 'text-muted-foreground', explain: () => 'Каталог ещё не запускал сервер — список появится в ближайшую сверку.' },
};
const PROBLEM = new Set(['auth', 'error', 'stale', 'offline']);

function ago(time: number | null) {
  if (!time) return 'ещё не сверялось';
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) return 'только что';
  if (minutes < 60) return `${minutes} мин назад`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} ч назад` : `${Math.round(hours / 24)} дн назад`;
}
const shortHost = (name: string) => /macbook/i.test(name) ? 'Mac' : name.split(/\s[—-]\s/)[0]!.replace(/\s*\(\d+\)$/, '');
const hue = (text: string) => { let v = 0; for (let i = 0; i < text.length; i++) v = (v * 31 + text.charCodeAt(i)) % 360; return v; };
const toolsWord = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'инструмент' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'инструмента' : 'инструментов'}`;
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);

function Avatar({ name, size = 'size-8' }: { name: string; size?: string }) {
  const h = hue(name);
  return <span aria-hidden="true" className={`${size} flex shrink-0 items-center justify-center rounded-lg text-sm font-semibold`}
    style={{ background: `hsl(${h} 60% 50% / 0.16)`, color: `hsl(${h} 55% 50%)` }}>{name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 1).toUpperCase() || '·'}</span>;
}
function StatusBadge({ s }: { s: Source }) {
  const st = STATUS[s.status] ?? STATUS.unlisted!;
  return <span className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium ${st.text}`} title={st.explain(s)}>
    <Icon name={st.icon} className="size-3.5 shrink-0"/><span>{st.label}</span></span>;
}
function Chip({ children, tone = 'muted', title }: { children: ReactNode; tone?: 'muted' | 'blue' | 'amber'; title?: string }) {
  const cls = { muted: 'bg-muted text-muted-foreground', blue: 'bg-blue-500/15 text-blue-700 dark:text-blue-300', amber: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' }[tone];
  return <span title={title} className={`inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] font-medium ${cls}`}>{children}</span>;
}
function NavItem({ label, count, active, dot, tone, onClick }: { label: string; count?: number; active: boolean; dot?: string; tone?: string; onClick: () => void }) {
  return <button type="button" aria-current={active ? 'true' : undefined} onClick={onClick} title={label}
    className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-[13px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring ${active ? 'bg-muted font-medium text-foreground' : 'text-foreground/75 hover:bg-muted/60 hover:text-foreground'} ${count === 0 && !active ? 'opacity-45' : ''}`}>
    {dot && <span className={`size-2 shrink-0 rounded-full ${dot}`}/>}
    <span className="min-w-0 flex-1 truncate">{label}</span>{count !== undefined && <span className={`shrink-0 text-xs tabular-nums ${tone ?? 'text-muted-foreground'}`}>{count}</span>}
  </button>;
}
function NavSection({ title, children }: { title: string; children: ReactNode }) {
  return <div><p className="px-2.5 pb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{title}</p><div className="space-y-0.5">{children}</div></div>;
}
function CopyCode({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" onClick={() => { void navigator.clipboard?.writeText(text); setDone(true); setTimeout(() => setDone(false), 1200); }}
    className="flex w-full cursor-pointer items-center gap-2 rounded-md bg-muted/60 px-2.5 py-1.5 text-left font-mono text-[12px] hover:bg-muted" title="Скопировать">
    <span className="min-w-0 flex-1 break-all">{text}</span><span className="shrink-0 text-[11px] text-muted-foreground">{done ? 'скопировано' : <Icon name="Copy" className="size-3.5"/>}</span>
  </button>;
}

const sourceFields = (s: Source) => [s.server, s.project, s.host, s.about, s.scope === 'shared' ? 'общий shared' : 'проектный project', s.id];

function ToolDocView({ d }: { d: ToolDoc }) {
  return <div className="mt-2 space-y-2 rounded-md bg-muted/40 px-2.5 py-2 text-[12px] leading-4">
    {d.params.length ? <table className="w-full border-collapse"><thead><tr className="text-left text-muted-foreground"><th className="pb-1 pr-2 font-medium">Поле</th><th className="pb-1 pr-2 font-medium">Тип</th><th className="pb-1 font-medium">Описание</th></tr></thead>
      <tbody>{d.params.map(p => <tr key={p.name} className="align-top"><td className="py-0.5 pr-2 font-mono">{p.name}{p.required && <span className="text-red-600">*</span>}</td><td className="py-0.5 pr-2 text-muted-foreground">{p.type}</td>
        <td className="py-0.5">{p.description || '—'}{p.values && <span className="block text-muted-foreground">{p.values}</span>}</td></tr>)}</tbody></table>
      : <p className="text-muted-foreground">Без параметров.</p>}
    <p><span className="text-muted-foreground">Пример: </span><code className="break-all">{JSON.stringify(d.example)}</code></p>
    <p><span className="text-muted-foreground">Ответ: </span>{d.returns}</p>
    <p className="text-muted-foreground">{d.how}{d.notes.length ? ' · ' + d.notes.join(' ') : ''}</p>
  </div>;
}

function Detail({ s, focusTool, onClose, onRefresh }: { s: Source; focusTool: string; onClose: () => void; onRefresh: (id: string) => void }) {
  const [filter, setFilter] = useState('');
  const rpc = useRpc<typeof rpcContract>();
  const [docs, setDocs] = useState<{ docs: ToolDoc[]; updatedAt: number | null } | null>(null);
  const [openTool, setOpenTool] = useState<string>(focusTool);
  useEffect(() => { let live = true; rpc.call('docs', { source: s.id }).then(r => { if (live) setDocs(r as any); }).catch(() => {}); return () => { live = false; }; }, [rpc, s.id, s.listedAt]);
  const docOf = (name: string) => docs?.docs.find(d => d.name === name);
  const st = STATUS[s.status] ?? STATUS.unlisted!;
  const tools = s.tools.filter(t => matchesFilter([t.name, t.summary], filter));
  const access = s.kind === 'bbplugin'
    ? [{ who: 'Все треды', what: 'встроенный инструмент BB, выдаётся плагином; вызывается напрямую по имени' }]
    : s.scope === 'project'
    ? [{ who: s.project, what: 'полный доступ — проект-владелец' }]
    : [{ who: s.project, what: 'полный доступ — владелец' }, ...s.grants.map(g => ({ who: g.projectName, what: `${g.mode === 'read' ? 'только чтение' : 'полный доступ'}${g.threads ? ` · тредов: ${g.threads.length}` : ''}` }))];
  useEffect(() => { if (focusTool) document.querySelector(`[data-tool="${CSS.escape(focusTool)}"]`)?.scrollIntoView({ block: 'center' }); }, [focusTool, s.id]);
  return <aside aria-label={`Источник ${s.server}`} className="absolute inset-0 z-20 flex flex-col bg-background lg:static lg:z-auto lg:w-[420px] lg:shrink-0 lg:border-l lg:border-border">
    <header className="flex items-center gap-3 px-5 pb-3 pt-5">
      <Avatar name={s.server} size="size-9"/>
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-base font-semibold">{s.server}</h2>
        <p className="truncate text-xs text-muted-foreground">{s.kind === 'bbplugin' ? 'Плагин BB' : `${s.project} · ${shortHost(s.host)}`}{s.kind === 'cli' ? ' · команда' : ''}{s.version ? ` · v${s.version}` : ''}</p>
      </div>
      <button type="button" onClick={onClose} aria-label="Закрыть" title="Закрыть · Esc" className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"><Icon name="X" className="size-4"/></button>
    </header>
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 pb-6">
      {s.about && <p className="text-sm leading-6 text-foreground/85">{s.about}</p>}
      <div className="rounded-lg border border-border px-3 py-2.5">
        <div className="flex items-center gap-2"><StatusBadge s={s}/><span className="flex-1"/>
          <button type="button" onClick={() => onRefresh(s.id)} className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><Icon name="RefreshCw" className="size-3.5"/>Сверить</button></div>
        <p className="mt-1 text-[13px] text-muted-foreground">{st.explain(s)}</p>
        {s.lastError && <p className="mt-2 break-words rounded-md bg-destructive/10 px-2 py-1.5 font-mono text-[11px] leading-4 text-destructive">{s.lastError.slice(0, 500)}</p>}
      </div>
      {s.card && <section className="space-y-2 text-[13px] leading-5">
        <h3 className="text-xs font-medium text-muted-foreground">Что это на самом деле</h3>
        <p>{s.card.underlying}</p>
        {s.card.allowed.length > 0 && <div><p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">Можно через каталог</p><ul className="list-disc pl-4">{s.card.allowed.map(a => <li key={a}>{a}</li>)}</ul></div>}
        {s.card.forbidden.length > 0 && <div><p className="text-xs font-medium text-red-700 dark:text-red-400">Нельзя — и почему</p><ul className="list-disc pl-4">{s.card.forbidden.map(a => <li key={a}>{a}</li>)}</ul></div>}
        <p className="text-xs text-muted-foreground">Расширить: {s.card.extend}</p>
      </section>}
      <section>
        <h3 className="mb-1.5 flex items-center gap-2 text-xs font-medium text-muted-foreground">Кому доступен {s.scope === 'shared' ? <Chip tone="blue">общий</Chip> : <Chip>проектный</Chip>}{s.strict && <Chip tone="amber">строгий</Chip>}</h3>
        <ul className="space-y-1 text-[13px]">{access.map(a => <li key={a.who} className="flex gap-1.5"><span className="font-medium">{a.who}</span><span className="text-muted-foreground">— {a.what}</span></li>)}</ul>
        {s.locked && <p className="mt-1.5 text-xs leading-5 text-amber-700 dark:text-amber-300">Закрыт владельцем: делиться с другими проектами нельзя; изменения — только отдельным вызовом агента по прямому поручению.</p>}
        {s.scope === 'project' && !s.locked && <p className="mt-1.5 text-xs leading-5 text-muted-foreground">Работает только в своём проекте. Открыть другим: <code className="rounded bg-muted px-1">bb tools share {s.id}</code>, затем <code className="rounded bg-muted px-1">bb tools grant</code>.</p>}
      </section>
      <section>
        <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">Как вызвать из треда</h3>
        {s.kind === 'bbplugin'
          ? <div className="space-y-1"><CopyCode text={focusTool || s.tools[0]?.name || ''}/><p className="text-xs text-muted-foreground">Вызывается напрямую по имени, без каталога.</p></div>
          : <div className="space-y-1"><CopyCode text={`bb tools search ${s.server}`}/><CopyCode text={`bb tools describe ${s.id}.${focusTool || s.tools[0]?.name || '<инструмент>'}`}/>{s.strict && <p className="text-xs text-muted-foreground">Строгий: только инструментами агента tool_search / tool_call.</p>}</div>}
      </section>
      <section>
        <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">Инструменты <span className="tabular-nums">{s.toolCount}</span>{s.toolCount > 0 && <span className="font-normal"> · чтение {s.reads}, запись {s.toolCount - s.reads}</span>}{docs?.updatedAt && <span className="font-normal"> · документация обновлена {ago(docs.updatedAt)}</span>}</h3>
        {s.toolCount > 0 && <p className="mb-1.5 text-[11px] text-muted-foreground">Нажми на инструмент — поля, пример вызова и ответ. Полностью: <code>bb tools docs {s.id}</code></p>}
        {s.toolCount > 8 && <input type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Фильтр инструментов" aria-label="Фильтр инструментов"
          className="mb-2 h-8 w-full rounded-md border border-input bg-background px-2.5 text-[13px] placeholder:text-muted-foreground/70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"/>}
        {!s.toolCount && <p className="text-[13px] text-muted-foreground">Список ещё не прочитан.</p>}
        {s.toolCount > 0 && <ul className="divide-y divide-border rounded-lg border border-border">
          {tools.map(t => <li key={t.name} data-tool={t.name} className={`px-3 py-2 ${t.name === focusTool ? 'bg-muted' : ''}`}>
            <button type="button" onClick={() => setOpenTool(o => (o === t.name ? '' : t.name))} className="flex w-full cursor-pointer items-center gap-2 text-left"><code className="min-w-0 flex-1 truncate text-[12px] font-medium" title={t.name}>{openTool === t.name ? '▾ ' : '▸ '}{t.name}</code>
              <RW t={t}/></button>
            <p className={`mt-0.5 text-[12px] leading-4 ${openTool === t.name ? '' : 'line-clamp-2'} ${t.summary ? 'text-muted-foreground' : 'italic text-muted-foreground/60'}`}>{(openTool === t.name && docOf(t.name)?.summary) || t.summary || 'Описания нет'}</p>
            {openTool === t.name && (docOf(t.name) ? <ToolDocView d={docOf(t.name)!}/> : <p className="mt-1 text-[12px] text-muted-foreground">Загрузка документации…</p>)}
          </li>)}
          {!tools.length && <li className="px-3 py-3 text-[13px] text-muted-foreground">Ничего не найдено</li>}
        </ul>}
      </section>
      <p className="font-mono text-[11px] text-muted-foreground/80">{s.id} · {s.registeredBy.file} · {s.transport}</p>
    </div>
  </aside>;
}

const RW_TITLE = { hint: 'Сервер сам пометил инструмент как читающий', manual: 'Отмечен читающим вручную', name: 'Сервер не указал; читающий по названию (get_, list_, search_…)' } as const;
function RW({ t }: { t: ToolRow }) {
  return t.readOnly ? <Chip title={t.readHow ? RW_TITLE[t.readHow] : undefined}>чтение</Chip> : <Chip tone="amber" title="Может менять данные; при доступе «только чтение» недоступен">запись</Chip>;
}

function SourceRow({ s, active, mirror = false, compact = false, onOpen }: { s: Source; active: boolean; mirror?: boolean; compact?: boolean; onOpen: () => void }) {
  const fallback = s.toolCount ? s.tools.slice(0, 3).map(t => t.summary || t.name).join(' · ') : (STATUS[s.status] ?? STATUS.unlisted!).explain(s);
  return <li className={`relative flex items-start gap-3 rounded-lg px-2.5 py-2 transition-colors sm:items-center ${active ? 'bg-muted' : 'hover:bg-muted/60'}`}>
    <button type="button" onClick={onOpen} className="absolute inset-0 cursor-pointer rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" aria-label={`Открыть «${s.server}»`}/>
    <Avatar name={s.server} size="size-7"/>
    <div className="pointer-events-none relative min-w-0 flex-1">
      <p className="flex min-w-0 items-center gap-2"><span className="min-w-0 truncate text-sm font-medium">{s.server}</span>
        {s.kind === 'cli' && <Chip>команда</Chip>}{s.kind === 'bbplugin' && <Chip>плагин BB</Chip>}{s.locked && <Chip tone="amber">только свой проект</Chip>}
        {s.scope === 'shared' && s.kind !== 'bbplugin' && <Chip tone="blue">{mirror && !compact ? `из «${s.project}»` : 'общий'}</Chip>}{s.status !== 'ok' && <StatusBadge s={s}/>}</p>
      <p className="line-clamp-1 text-[13px] leading-5 text-muted-foreground">{s.about || fallback}</p>
    </div>
    <span className={`pointer-events-none relative hidden w-28 shrink-0 text-right text-xs leading-4 text-muted-foreground ${compact ? '' : 'sm:block'}`}>
      <span className="block tabular-nums">{s.toolCount ? toolsWord(s.toolCount) : '—'}</span><span className="block truncate">{shortHost(s.host)}</span></span>
  </li>;
}

function ToolHit({ s, t, compact = false, onOpen }: { s: Source; t: ToolRow; compact?: boolean; onOpen: () => void }) {
  return <li className="relative flex items-start gap-3 rounded-lg px-2.5 py-2 transition-colors hover:bg-muted/60">
    <button type="button" onClick={onOpen} className="absolute inset-0 cursor-pointer rounded-lg" aria-label={`Открыть ${t.name}`}/>
    <Avatar name={s.server} size="size-7"/>
    <div className="pointer-events-none relative min-w-0 flex-1">
      <p className="flex min-w-0 items-center gap-2"><code className="min-w-0 truncate text-[13px] font-medium">{t.name}</code><RW t={t}/></p>
      <p className="line-clamp-1 text-[13px] leading-5 text-muted-foreground">{t.summary || 'Описания нет'}</p>
    </div>
    <span className={`pointer-events-none relative hidden w-36 shrink-0 text-right text-xs leading-4 text-muted-foreground ${compact ? '' : 'sm:block'}`}><span className="block truncate">{s.server}</span><span className="block truncate">{s.project}</span></span>
  </li>;
}

function Page({ subPath }: { subPath: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [data, setData] = useState<Registry | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [view, setView] = useState<View>({ kind: 'all' });
  const [syncing, setSyncing] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const load = useCallback(async () => {
    try { setData(await rpc.call('registry', null) as Registry); setError(''); } catch (e: any) { setError(String(e?.message ?? e)); }
  }, [rpc]);
  useEffect(() => { void load(); const t = setInterval(() => void load(), 20_000); return () => clearInterval(t); }, [load]);
  const refresh = async (source?: string) => {
    setSyncing(true);
    try { await rpc.call('refresh', source ? { source } : {}); } catch (e: any) { setError(String(e?.message ?? e)); }
    setTimeout(() => { void load().finally(() => setSyncing(false)); }, source ? 6000 : 12000);
  };
  const parts = subPath.split('/').filter(Boolean).map(decodeURIComponent);
  const openId = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : '';
  const focusTool = parts[2] ?? '';
  const open = (id: string | null, tool?: string) => navigate.toPluginPanel(PANEL, id ? { subPath: [...id.split('/'), ...(tool ? [tool] : [])].join('/'), replace: Boolean(openId) } : { replace: true });
  const live = useMemo(() => (data?.sources ?? []).filter(s => s.status !== 'removed'), [data]);
  const opened = live.find(s => s.id === openId) ?? null;
  const inView = (s: Source) => view.kind === 'all' || (view.kind === 'type' && s.kind === view.type) || (view.kind === 'scope' && s.scope === view.scope) || (view.kind === 'project' && s.project === view.name)
    || (view.kind === 'host' && s.host === view.name) || (view.kind === 'attention' && PROBLEM.has(s.status));
  const scoped = live.filter(inView);
  const q = query.trim();
  const hits = useMemo(() => {
    if (!q) return [];
    // Same ranking as `bb tools search`, so the page and agents see the same order.
    const bySource = new Map(scoped.map(s => [s.id, s]));
    const entries = scoped.flatMap(s => s.tools.map(t => ({ source: { id: s.id, server: s.server, projectName: s.project } as any, tool: { name: t.name, description: t.summary, _row: t } as any })));
    return search(entries, q, 1000).map(h => ({ s: bySource.get(h.source.id)!, t: (h.tool as any)._row as ToolRow }));
  }, [scoped, q]);
  const sourceHits = q ? scoped.filter(s => matchesFilter(sourceFields(s), q)) : scoped;
  const projects = useMemo(() => { const m = new Map<string, number>(); for (const s of live) m.set(s.project, (m.get(s.project) ?? 0) + 1); return [...m].sort((a, b) => a[0].localeCompare(b[0], 'ru')); }, [live]);
  const groups = useMemo(() => {
    if (view.kind === 'project') return [{ name: '', items: sourceHits, mirror: false }];
    // A shared source lives in its own project and is mirrored in «Общие» with a mark.
    const m = new Map<string, Source[]>();
    for (const s of sourceHits) m.set(s.project, [...(m.get(s.project) ?? []), s]);
    const shared = view.kind === 'scope' && view.scope === 'project' ? [] : sourceHits.filter(s => s.scope === 'shared' && s.kind !== 'bbplugin');
    return [{ name: 'Общие', items: shared, mirror: true }, ...[...m].sort((a, b) => a[0].localeCompare(b[0], 'ru')).map(([name, items]) => ({ name, items, mirror: false }))];
  }, [sourceHits, view.kind]);
  const totalTools = scoped.reduce((n, s) => n + s.toolCount, 0);
  const problems = live.filter(s => PROBLEM.has(s.status)).length;
  const title = view.kind === 'type' ? ({ mcp: 'MCP-серверы', cli: 'Команды на машинах', bbplugin: 'Плагины BB' } as const)[view.type] : view.kind === 'all' ? 'Все источники' : view.kind === 'scope' ? (view.scope === 'shared' ? 'Общие' : 'Проектные') : view.kind === 'attention' ? 'Требуют внимания' : view.kind === 'host' ? `На ${shortHost(view.name)}` : view.name;
  const is = (v: View) => JSON.stringify(v) === JSON.stringify(view);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !typing(e.target)) { e.preventDefault(); searchRef.current?.focus(); }
      else if (e.key === 'Escape' && opened && !typing(e.target)) open(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  return <div className="relative flex h-full min-h-0">
    <nav aria-label="Разделы каталога" className={`hidden w-60 shrink-0 flex-col border-r border-border ${opened ? "2xl:flex" : "md:flex"}`}>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 pb-4 pt-4">
        <div className="space-y-0.5">
          <NavItem label="Все источники" count={live.length} active={is({ kind: 'all' })} onClick={() => setView({ kind: 'all' })}/>
          {problems > 0 && <NavItem label="Требуют внимания" count={problems} tone="font-medium text-red-600 dark:text-red-400" active={is({ kind: 'attention' })} onClick={() => setView({ kind: 'attention' })}/>}
        </div>
        <NavSection title="Тип">
          <NavItem label="MCP-серверы" count={live.filter(s => s.kind === 'mcp').length} active={is({ kind: 'type', type: 'mcp' })} onClick={() => setView({ kind: 'type', type: 'mcp' })}/>
          <NavItem label="Команды на машинах" count={live.filter(s => s.kind === 'cli').length} active={is({ kind: 'type', type: 'cli' })} onClick={() => setView({ kind: 'type', type: 'cli' })}/>
          <NavItem label="Плагины BB" count={live.filter(s => s.kind === 'bbplugin').length} active={is({ kind: 'type', type: 'bbplugin' })} onClick={() => setView({ kind: 'type', type: 'bbplugin' })}/>
        </NavSection>
        <NavSection title="Доступ">
          <NavItem label="Общие" count={live.filter(s => s.scope === 'shared' && s.kind !== 'bbplugin').length} active={is({ kind: 'scope', scope: 'shared' })} onClick={() => setView({ kind: 'scope', scope: 'shared' })}/>
          <NavItem label="Проектные" count={live.filter(s => s.scope === 'project').length} active={is({ kind: 'scope', scope: 'project' })} onClick={() => setView({ kind: 'scope', scope: 'project' })}/>
        </NavSection>
        <NavSection title="Проекты">
          {projects.map(([name, n]) => <NavItem key={name} label={name} count={n} active={is({ kind: 'project', name })} onClick={() => setView({ kind: 'project', name })}/>)}
        </NavSection>
        <NavSection title="Машины">
          {(data?.hosts ?? []).map(h => <NavItem key={h.id} label={shortHost(h.name)} dot={h.connected ? 'bg-emerald-500' : 'bg-slate-400'} count={live.filter(s => s.host === h.name).length}
            active={is({ kind: 'host', name: h.name })} onClick={() => setView({ kind: 'host', name: h.name })}/>)}
        </NavSection>
      </div>
      <p className="border-t border-border px-4 py-2.5 text-[11px] leading-4 text-muted-foreground">Числа — источники инструментов. Агенты ищут так же: <code>bb tools search &lt;что нужно&gt;</code></p>
    </nav>
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-4 py-5 sm:px-6">
        <header className="flex items-center justify-between gap-3">
          <h1 className="truncate text-lg font-semibold tracking-tight">{title}<span className="ml-2 text-sm font-normal tabular-nums text-muted-foreground">{data ? (q ? `найдено ${toolsWord(hits.length)}` : `${scoped.length} ${scoped.length % 10 === 1 && scoped.length % 100 !== 11 ? 'источник' : scoped.length % 10 >= 2 && scoped.length % 10 <= 4 && (scoped.length % 100 < 10 || scoped.length % 100 >= 20) ? 'источника' : 'источников'} · ${toolsWord(totalTools)}`) : ''}</span></h1>
          <button type="button" disabled={!data || syncing} onClick={() => void refresh()} title="Перечитать конфиги и списки инструментов на всех машинах"
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground disabled:cursor-default disabled:opacity-60">
            <Icon name="RefreshCw" className={`size-3.5 ${syncing ? 'animate-spin' : ''}`}/><span>{syncing ? 'Сверяю машины…' : `Сверено ${ago(data?.checkedAt ?? null)}`}</span>
          </button>
        </header>
        {error && <p role="alert" className="mt-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
        <div className="relative mt-4">
          <Icon name="Search" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/>
          <input ref={searchRef} type="search" value={query} onChange={e => setQuery(e.target.value)} aria-label="Поиск инструментов"
            placeholder={view.kind === 'all' ? 'Что нужно сделать? Например: прочитать гугл таблицу' : `Найти в разделе «${title}»`}
            className="h-9 w-full rounded-md border border-input bg-background pl-9 pr-3 text-sm placeholder:text-muted-foreground/70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"/>
        </div>
        <div className="mt-4 space-y-6">
          {!data && !error && <ul className="space-y-1">{Array.from({ length: 8 }, (_, i) => <li key={i} className="h-[52px] animate-pulse rounded-lg bg-muted/40"/>)}</ul>}
          {data && q && <>
            {sourceHits.length > 0 && <section>
              <h2 className="flex items-baseline gap-2 border-b border-border px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">Источники<span className="tabular-nums opacity-70">{sourceHits.length}</span></h2>
              <ul className="mt-1">{sourceHits.slice(0, 20).map(s => <SourceRow key={s.id} s={s} compact={!!opened} active={s.id === openId} onOpen={() => open(s.id)}/>)}</ul>
            </section>}
            <section>
              <h2 className="flex items-baseline gap-2 border-b border-border px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">Инструменты<span className="tabular-nums opacity-70">{hits.length}</span></h2>
              <ul className="mt-1">{hits.slice(0, 150).map(({ s, t }) => <ToolHit key={s.id + t.name} s={s} t={t} compact={!!opened} onOpen={() => open(s.id, t.name)}/>)}</ul>
              {hits.length > 150 && <p className="px-2.5 pt-2 text-xs text-muted-foreground">Показаны первые 150 — уточни запрос.</p>}
              {!hits.length && <p className="px-2.5 py-10 text-center text-sm text-muted-foreground">По запросу «{q}» ничего не нашлось</p>}
            </section>
          </>}
          {data && !q && groups.map(g => g.items.length > 0 && <section key={g.name || 'flat'}>
            {g.name && <h2 className="flex items-baseline gap-2 border-b border-border px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">{g.name}<span className="tabular-nums opacity-70">{g.items.length}</span></h2>}
            <ul className={g.name ? 'mt-1' : ''}>{g.items.map(s => <SourceRow key={s.id} s={s} compact={!!opened} mirror={'mirror' in g && g.mirror} active={s.id === openId} onOpen={() => open(s.id)}/>)}</ul>
          </section>)}
          {data && !q && !scoped.length && <p className="px-2 py-16 text-center text-sm text-muted-foreground">В этом разделе пусто</p>}
        </div>
      </div>
    </div>
    {opened && <Detail key={opened.id} s={opened} focusTool={focusTool} onClose={() => open(null)} onRefresh={id => void refresh(id)}/>}
  </div>;
}

export default definePluginApp(app => {
  app.experimental_icons.register({ name: 'tool-catalog/nav', component: NavIcon });
  app.slots.navPanel({ id: 'registry', title: 'Инструменты', icon: 'tool-catalog/nav', path: PANEL, component: Page });
});
