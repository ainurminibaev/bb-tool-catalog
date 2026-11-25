#!/usr/bin/env python3
"""Events of a Google calendar with «remind N minutes before» and the repeat rule — read only.

A thin catalog source (type cli) next to the workspace-mcp calendar: that server prints an event's reminders only when
they are its own (useDefault=false); with the calendar's standard reminders it prints nothing, and it never shows the
calendar's defaultReminders. This reads the same Google login (the file workspace-mcp keeps; client id and secret are
in it or in the environment), asks only GET endpoints of the Calendar API, and returns per event:
  remind_minutes — the event's own overrides, otherwise the calendar's defaultReminders; [] — no reminders at all;
  remind_source  — "own" | "calendar default" | "none";
  repeat         — the series' RRULE/RDATE/EXDATE lines (from the series itself for an instance of a series).
The access token lives in memory only; the login file is never written. Nothing is printed but the result.

  google-calendar-reminders.py events [--calendar primary] [--from ISO] [--to ISO] [--query TEXT] [--max 50]
  google-calendar-reminders.py calendars
Login: WORKSPACE_MCP_CREDENTIALS_DIR and USER_GOOGLE_EMAIL (as for workspace-mcp), or GOOGLE_LOGIN_FILE.
"""
import argparse
import datetime
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API = os.environ.get('GOOGLE_CALENDAR_API', 'https://www.googleapis.com/calendar/v3')


def login_file() -> Path:
    if os.environ.get('GOOGLE_LOGIN_FILE'):
        return Path(os.environ['GOOGLE_LOGIN_FILE'])
    folder, email = os.environ.get('WORKSPACE_MCP_CREDENTIALS_DIR', ''), os.environ.get('USER_GOOGLE_EMAIL', '')
    if not (folder and email):
        raise SystemExit('нужен вход: нет WORKSPACE_MCP_CREDENTIALS_DIR и USER_GOOGLE_EMAIL')
    return Path(folder) / f'{email}.json'


class Calendar:
    def __init__(self, path: Path):
        try:
            creds = json.loads(path.read_text())
        except FileNotFoundError:
            raise SystemExit('нужен вход: файла входа Google нет') from None
        self.refresh = creds.get('refresh_token')
        self.client_id = creds.get('client_id') or os.environ.get('GOOGLE_OAUTH_CLIENT_ID')
        self.client_secret = creds.get('client_secret') or os.environ.get('GOOGLE_OAUTH_CLIENT_SECRET')
        self.token_uri = os.environ.get('GOOGLE_TOKEN_URI') or creds.get('token_uri') or 'https://oauth2.googleapis.com/token'
        if not (self.refresh and self.client_id and self.client_secret):
            raise SystemExit('нужен вход: во входе Google нет данных для обновления')
        self.token = None

    def _new_token(self):
        body = urllib.parse.urlencode({'grant_type': 'refresh_token', 'refresh_token': self.refresh,
                                       'client_id': self.client_id, 'client_secret': self.client_secret}).encode()
        try:
            with urllib.request.urlopen(urllib.request.Request(self.token_uri, data=body), timeout=30) as r:
                self.token = json.load(r)['access_token']
        except urllib.error.HTTPError as e:
            raise SystemExit(f'нужен вход: Google не обновил вход ({e.code})') from None

    def get(self, path, params=None):
        if not self.token:
            self._new_token()
        url = API + path + ('?' + urllib.parse.urlencode(params) if params else '')
        for attempt in (1, 2):
            req = urllib.request.Request(url, headers={'Authorization': f'Bearer {self.token}'})  # GET only
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    return json.load(r)
            except urllib.error.HTTPError as e:
                if e.code == 401 and attempt == 1:
                    self._new_token()
                    continue
                raise SystemExit(f'Google Calendar ответил {e.code} на {path.split("?")[0]}') from None


def effective(event: dict, defaults: list) -> tuple[list, str]:
    """Minutes before the start to remind, and where they come from. Popup and email are both reminders."""
    r = event.get('reminders') or {}
    if r.get('useDefault', True):
        mins = sorted({int(x['minutes']) for x in defaults if 'minutes' in x})
        return mins, 'calendar default' if mins else 'none'
    mins = sorted({int(x['minutes']) for x in r.get('overrides') or [] if 'minutes' in x})
    return mins, 'own' if mins else 'none'


def words(minutes: list, source: str) -> str:
    if not minutes:
        return 'без напоминаний'
    def one(m):
        if m and m % 1440 == 0:
            return f'{m // 1440} дн'
        if m and m % 60 == 0:
            return f'{m // 60} ч'
        return f'{m} мин'
    where = {'own': 'своё у события', 'calendar default': 'стандартное календаря'}.get(source, '')
    return 'напомнить за ' + ', '.join(one(m) for m in minutes) + (f' ({where})' if where else '')


def events(cal: Calendar, calendar_id: str, time_min: str, time_max: str | None, query: str | None, limit: int) -> dict:
    entry = cal.get(f'/users/me/calendarList/{urllib.parse.quote(calendar_id, safe="")}')
    defaults = entry.get('defaultReminders') or []
    params = {'singleEvents': 'true', 'orderBy': 'startTime', 'timeMin': time_min, 'maxResults': max(1, min(limit, 250))}
    if time_max:
        params['timeMax'] = time_max
    if query:
        params['q'] = query
    items = cal.get(f'/calendars/{urllib.parse.quote(calendar_id, safe="")}/events', params).get('items', [])
    series = {}
    out = []
    for e in items:
        if e.get('status') == 'cancelled':
            continue
        mins, source = effective(e, defaults)
        sid = e.get('recurringEventId')
        repeat = e.get('recurrence')
        if sid and not repeat:
            if sid not in series:
                series[sid] = cal.get(f'/calendars/{urllib.parse.quote(calendar_id, safe="")}/events/{urllib.parse.quote(sid, safe="")}').get('recurrence') or []
            repeat = series[sid]
        start = e.get('start', {})
        out.append({'id': e.get('id'), 'title': e.get('summary', ''), 'start': start.get('dateTime') or start.get('date'),
                    'all_day': 'date' in start, 'remind_minutes': mins, 'remind_source': source,
                    'remind': words(mins, source), 'repeat': repeat or [], 'series_id': sid, 'link': e.get('htmlLink')})
    return {'calendar': entry.get('summary') or calendar_id, 'time_zone': entry.get('timeZone'),
            'calendar_default_reminders': sorted({int(x['minutes']) for x in defaults if 'minutes' in x}), 'events': out}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    ev = sub.add_parser('events')
    ev.add_argument('--calendar', default='primary')
    ev.add_argument('--from', dest='time_min')
    ev.add_argument('--to', dest='time_max')
    ev.add_argument('--query')
    ev.add_argument('--max', type=int, default=50)
    sub.add_parser('calendars')
    a = ap.parse_args(argv)
    cal = Calendar(login_file())
    if a.cmd == 'calendars':
        items = cal.get('/users/me/calendarList').get('items', [])
        result = [{'id': c['id'], 'title': c.get('summary'), 'primary': bool(c.get('primary')),
                   'default_reminders': sorted({int(x['minutes']) for x in c.get('defaultReminders') or [] if 'minutes' in x})}
                  for c in items]
    else:
        now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')
        day = lambda v: v + 'T00:00:00Z' if v and len(v) == 10 else v  # a bare date — from its start, UTC
        result = events(cal, a.calendar, day(a.time_min) or now, day(a.time_max), a.query, a.max)
    print(json.dumps(result, ensure_ascii=False, indent=1))
    return 0


if __name__ == '__main__':
    sys.exit(main())
