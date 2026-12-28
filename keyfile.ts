import { constants } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** The one folder outside a project where a source's `envFile` may lie. It is set here, not in the list of sources. */
export const keysFolder = () => join(homedir(), '.config', 'vallis', 'keys');

const within = (path: string, folder: string) => path.startsWith(folder.endsWith('/') ? folder : folder + '/');
const own = (uid: number) => !process.getuid || uid === process.getuid();

/** Values a source keeps in its file: they never leave this host, in an error neither. */
export function hide(text: string, values: Iterable<string>): string {
  let out = text;
  for (const value of [...new Set(values)].filter(v => v.length >= 6).sort((a, b) => b.length - a.length)) {
    for (const form of new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) out = out.split(form).join('•••');
  }
  return out;
}

/** The text of an `envFile`: inside the project as before, or in the account's keys folder, and then its real place, owner and rights are checked. */
export async function readEnvFile(dir: string, named: string): Promise<{ text: string; outside: boolean }> {
  const project = resolve(dir);
  const path = named.startsWith('~/') ? join(homedir(), named.slice(2)) : isAbsolute(named) ? resolve(named) : resolve(project, named);
  if (within(path, project)) {
    try { return { text: await readFile(path, 'utf8'), outside: false }; }
    catch { throw new Error(`Нет файла ${named} на этой машине`); }
  }
  const keys = keysFolder();
  if (!within(path, keys)) throw new Error('envFile: файл должен лежать в папке проекта или в папке ключей ~/.config/vallis/keys');
  const wrong = (why: string) => new Error(`Файл ключа источника не принят: ${why}`);
  let folder: string, real: string;
  try { folder = await realpath(keys); real = await realpath(path); }
  catch { throw wrong('его нет в папке ключей на этой машине'); }
  if (!within(real, folder)) throw wrong('ссылка ведёт за пределы папки ключей');
  for (let at = dirname(real); ; at = dirname(at)) {
    const info = await lstat(at);
    if (!info.isDirectory() || !own(info.uid) || info.mode & 0o077) throw wrong('папка ключей должна принадлежать этой учётке и быть закрыта для других (0700)');
    if (at === folder) break;
  }
  // The very file that was checked is read: no link in its place, no pipe that would hold the call.
  const file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw wrong('он не читается'); });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink > 1) throw wrong('это не обычный файл');
    if (!own(info.uid) || (info.mode & 0o777) !== 0o600) throw wrong('он должен принадлежать этой учётке и читаться только ею (0600)');
    if (info.size > 1_000_000) throw wrong('он слишком большой');
    return { text: await file.readFile('utf8'), outside: true };
  } finally { await file.close(); }
}
