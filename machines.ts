// Machine state (С104): which machines of this BB are on line, when they were last seen, and whether a machine with a
// screen is ready for work on it. Pure helpers here (unit-tested); the probe runs on the machine itself (host.ts).

/** What the machine says about itself: a quick read-only look, no prompts, no other applications. */
export type Probe = {
  platform: string;           // node's process.platform
  screen?: { display?: 'on' | 'asleep'; locked?: boolean; user?: boolean } | null; // null — no screen to speak of
  uptimeSec?: number;
  checkedMs?: number;
};

export type MachineRow = {
  name: string; id: string; online: boolean; lastSeen: string | null;
  answers: boolean | null;    // null — not asked (not on line)
  screen: Probe['screen'] | undefined;
  ready: boolean;             // can an agent start work there now
  state: string;              // one line in words
};

/** osascript JXA output on macOS: {"asleep":bool,"locked":bool,"user":bool} — CoreGraphics only, no app is scripted. */
export function parseMacScreen(text: string): Probe['screen'] {
  try {
    const v = JSON.parse(String(text).trim());
    return { display: v.asleep ? 'asleep' : 'on', locked: !!v.locked, user: v.user !== false };
  } catch { return undefined; }
}

/** `ioreg -n Root -d1` fallback for the lock: "CGSSessionScreenIsLocked"=Yes somewhere in IOConsoleUsers. */
export function parseIoregLock(text: string): boolean | undefined {
  const m = String(text).match(/"CGSSessionScreenIsLocked"\s*=\s*(Yes|No)/);
  return m ? m[1] === 'Yes' : undefined;
}

const ago = (ms: number, now: number) => {
  const min = Math.round((now - ms) / 60_000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} ч назад` : `${Math.round(h / 24)} дн назад`;
};

export function machineRow(host: { id: string; name: string; status: string; lastSeenAt?: number | null }, probe: Probe | 'timeout' | 'error' | null, now = Date.now()): MachineRow {
  const online = host.status === 'connected';
  const lastSeen = host.lastSeenAt ? new Date(host.lastSeenAt).toISOString() : null;
  const base = { name: host.name, id: host.id, online, lastSeen };
  if (!online) {
    return { ...base, answers: null, screen: undefined, ready: false,
      state: `не на связи${host.lastSeenAt ? `, последний раз ${ago(host.lastSeenAt, now)}` : ''} — работу на ней не обещать` };
  }
  if (probe === 'timeout' || probe === 'error' || !probe) {
    return { ...base, answers: false, screen: undefined, ready: false,
      state: 'числится на связи, но команды не выполняет (вероятно, спит) — работу на ней не обещать, предложить разбудить' };
  }
  const s = probe.screen;
  if (s === undefined && probe.platform === 'darwin')
    return { ...base, answers: true, screen: s, ready: true, state: 'на связи, отвечает; спит ли экран — узнать не удалось' };
  if (s === null || s === undefined) return { ...base, answers: true, screen: s, ready: true, state: 'на связи, отвечает' };
  if (s.display === 'asleep') return { ...base, answers: true, screen: s, ready: false, state: 'на связи, экран спит — работа с экраном и приложениями не пойдёт, предложить разбудить' };
  if (s.locked) return { ...base, answers: true, screen: s, ready: false, state: 'на связи, вход заблокирован — работа с экраном и приложениями не пойдёт, предложить разблокировать' };
  if (s.user === false) return { ...base, answers: true, screen: s, ready: false, state: 'на связи, никто не вошёл — работа с экраном не пойдёт' };
  return { ...base, answers: true, screen: s, ready: true, state: 'на связи, экран включён, вход открыт — готова к работе' };
}

export function machinesText(rows: MachineRow[]): string {
  return rows.map(r => `${r.name}: ${r.state}`).join('\n') || 'Машин нет';
}
