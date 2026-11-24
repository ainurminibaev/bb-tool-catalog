#!/usr/bin/env python3
"""Move named MCP servers from the engines' settings into a project's catalog file, with a backup and a rollback.

After the move the engines no longer load those servers into every conversation; the catalog (tool-catalog plugin)
finds them in `<project>/.bb/tool-sources.json` and serves them through tool_search / tool_call / tool_run.

  move-to-catalog.py --project DIR --server NAME [--server NAME ...] [--codex-config FILE] [--dry-run]
  move-to-catalog.py --rollback BACKUP_DIR

Sources looked at, in order: the Codex settings (default $CODEX_HOME/config.toml, else ~/.codex/config.toml),
`<project>/.codex/config.toml`, `<project>/.mcp.json`. A server found in several is taken from the first and removed
from all. Values (keys, tokens, paths) are copied as they are and never printed: output names servers and field
names only. The catalog file gets mode 600.
"""
import argparse
import datetime
import json
import os
import re
import shutil
import sys
import tomllib
from pathlib import Path

CATALOG = Path('.bb/tool-sources.json')


def codex_entry(raw: dict) -> dict:
    """Codex [mcp_servers.<name>] table → the .mcp.json shape the catalog reads (same mapping as the catalog's parser)."""
    if raw.get('url'):
        headers = dict(raw.get('http_headers') or {})
        if raw.get('bearer_token_env_var'):
            headers['Authorization'] = 'Bearer ${' + raw['bearer_token_env_var'] + '}'
        for header, var in (raw.get('env_http_headers') or {}).items():
            headers[header] = '${' + var + '}'
        out = {'type': 'http', 'url': raw['url']}
        if headers:
            out['headers'] = headers
        return out
    out = {'command': raw['command'], 'args': list(raw.get('args') or [])}
    if raw.get('env'):
        out['env'] = dict(raw['env'])
    if raw.get('cwd'):
        out['cwd'] = raw['cwd']
    return out


def header_name(line: str):
    """Server name of a `[mcp_servers.<name>...]` table header, or None for any other line."""
    m = re.match(r'^\s*\[\s*mcp_servers\.(?:"([^"]+)"|\'([^\']+)\'|([A-Za-z0-9_-]+))\s*(?:\.[^\]]*)?\]\s*(?:#.*)?$', line)
    return (m.group(1) or m.group(2) or m.group(3)) if m else None


def drop_codex_servers(text: str, names: set) -> str:
    """Remove the tables of the named servers (and their sub-tables) from Codex TOML text, leaving the rest as is."""
    out, skipping = [], False
    for line in text.splitlines(keepends=True):
        if re.match(r'^\s*\[', line):
            skipping = header_name(line) in names
        if not skipping:
            out.append(line)
    return ''.join(out)


def write_private(path: Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(text)
    os.replace(tmp, path)


def backup(files: list, root: Path) -> Path:
    stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    dest = root / f'tool-catalog-{stamp}'
    dest.mkdir(parents=True, mode=0o700)
    manifest = []
    for i, f in enumerate(files):
        entry = {'path': str(f), 'existed': f.exists()}
        if f.exists():
            copy = dest / f'{i}-{f.name}'
            shutil.copy2(f, copy)
            os.chmod(copy, 0o600)
            entry['copy'] = copy.name
        manifest.append(entry)
    (dest / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
    return dest


def rollback(dest: Path):
    manifest = json.loads((dest / 'manifest.json').read_text())
    for entry in manifest:
        path = Path(entry['path'])
        if entry['existed']:
            shutil.copy2(dest / entry['copy'], path)
            print(f'возвращён {path}')
        elif path.exists():
            path.unlink()
            print(f'убран {path} (его не было до переноса)')


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--project', type=Path)
    ap.add_argument('--server', action='append', default=[])
    ap.add_argument('--codex-config', type=Path)
    ap.add_argument('--backup-root', type=Path, default=Path.home() / '.vallis-backup')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--rollback', type=Path)
    a = ap.parse_args(argv)
    if a.rollback:
        rollback(a.rollback)
        return 0
    if not a.project or not a.server:
        ap.error('--project and at least one --server are required')
    project = a.project.resolve()
    codex_home = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex')
    codex_files = [a.codex_config or codex_home / 'config.toml', project / '.codex/config.toml']
    mcp_json = project / '.mcp.json'
    catalog = project / CATALOG

    wanted, found, touched = set(a.server), {}, []
    for f in codex_files:
        if not f.exists():
            continue
        servers = (tomllib.loads(f.read_text()).get('mcp_servers') or {})
        hit = wanted & set(servers)
        for name in hit:
            found.setdefault(name, (codex_entry(servers[name]), str(f)))
        if hit:
            touched.append(f)
    if mcp_json.exists():
        servers = json.loads(mcp_json.read_text()).get('mcpServers') or {}
        hit = wanted & set(servers)
        for name in hit:
            found.setdefault(name, (dict(servers[name]), str(mcp_json)))
        if hit:
            touched.append(mcp_json)

    missing = wanted - set(found)
    current = json.loads(catalog.read_text()) if catalog.exists() else {}
    already = set((current.get('mcpServers') or {})) & wanted
    for name in sorted(missing):
        print(f'нет в настройках: {name}' + (' (уже в каталоге)' if name in already else ''))
    if not found:
        return 0 if missing <= already else 1
    for name, (entry, origin) in sorted(found.items()):
        print(f'{name}: из {origin} → {catalog} (поля: {", ".join(sorted(entry))})')
    if a.dry_run:
        print('проба: ничего не изменено')
        return 0

    dest = backup(sorted(set(touched)) + [catalog], a.backup_root)
    print(f'копия: {dest}')
    current.setdefault('mcpServers', {})
    for name, (entry, _) in found.items():
        current['mcpServers'][name] = entry
    write_private(catalog, json.dumps(current, ensure_ascii=False, indent=2) + '\n')
    for f in touched:
        if f.suffix == '.toml':
            text = drop_codex_servers(f.read_text(), set(found))
            left = set((tomllib.loads(text).get('mcp_servers') or {}))
            if left & set(found):
                rollback(dest)
                raise SystemExit(f'{f}: не удалось убрать серверы, всё возвращено')
            mode = f.stat().st_mode & 0o777
            f.write_text(text)
            os.chmod(f, mode)
        else:
            data = json.loads(f.read_text())
            for name in found:
                data['mcpServers'].pop(name, None)
            f.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
        print(f'убрано из {f}')
    print(f'откат: {Path(sys.argv[0]).name} --rollback {dest}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
