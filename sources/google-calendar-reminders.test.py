"""google-calendar-reminders.py on a fake Calendar API: standard, own and no reminders, a series' repeat rule, GET only."""
import importlib.util, io, json, os, sys, tempfile, threading, unittest, contextlib, urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

spec = importlib.util.spec_from_file_location('gcr', Path(__file__).with_name('google-calendar-reminders.py'))
gcr = importlib.util.module_from_spec(spec); spec.loader.exec_module(gcr)

SEEN = []
EVENTS = [
    {'id': 'e1', 'summary': 'Созвон по умолчанию', 'start': {'dateTime': '2026-11-26T10:00:00+03:00'}, 'reminders': {'useDefault': True}},
    {'id': 'e2', 'summary': 'Своё напоминание', 'start': {'dateTime': '2026-11-26T12:00:00+03:00'},
     'reminders': {'useDefault': False, 'overrides': [{'method': 'popup', 'minutes': 1440}, {'method': 'email', 'minutes': 30}]}},
    {'id': 'e3', 'summary': 'Без напоминаний', 'start': {'date': '2026-11-27'}, 'reminders': {'useDefault': False}},
    {'id': 's1_20261128', 'summary': 'Планёрка', 'recurringEventId': 's1', 'start': {'dateTime': '2026-11-28T09:00:00+03:00'}, 'reminders': {'useDefault': True}},
    {'id': 'gone', 'status': 'cancelled'},
]


class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, body, code=200):
        data = json.dumps(body).encode(); self.send_response(code); self.end_headers(); self.wfile.write(data)
    def do_POST(self):
        SEEN.append(('POST', self.path))
        if self.path == '/token':
            return self.reply({'access_token': 'fake-access'})
        self.reply({}, 405)
    def do_GET(self):
        SEEN.append(('GET', self.path))
        if self.headers.get('Authorization') != 'Bearer fake-access':
            return self.reply({}, 401)
        path = urllib.parse.urlparse(self.path).path
        if path.endswith('/calendarList/primary'):
            return self.reply({'summary': 'Мой календарь', 'timeZone': 'Europe/Moscow', 'defaultReminders': [{'method': 'popup', 'minutes': 10}]})
        if path.endswith('/calendarList'):
            return self.reply({'items': [{'id': 'primary-id', 'summary': 'Мой', 'primary': True, 'defaultReminders': [{'method': 'popup', 'minutes': 10}]}]})
        if path.endswith('/events'):
            return self.reply({'items': EVENTS})
        if path.endswith('/events/s1'):
            return self.reply({'id': 's1', 'recurrence': ['RRULE:FREQ=WEEKLY;BYDAY=FR']})
        self.reply({}, 404)


class Reminders(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(('127.0.0.1', 0), Fake); threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        base = f'http://127.0.0.1:{cls.srv.server_port}'
        gcr.API = base + '/calendar/v3'
        os.environ['GOOGLE_TOKEN_URI'] = base + '/token'
        login = Path(tempfile.mkdtemp()) / 'agent@example.com.json'
        login.write_text(json.dumps({'refresh_token': 'fake-refresh', 'client_id': 'cid', 'client_secret': 'cs'}))
        os.environ['WORKSPACE_MCP_CREDENTIALS_DIR'], os.environ['USER_GOOGLE_EMAIL'] = str(login.parent), 'agent@example.com'
        cls.login = login

    @classmethod
    def tearDownClass(cls): cls.srv.shutdown()

    def run_cli(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gcr.main(list(args))
        return json.loads(out.getvalue()), out.getvalue()

    def test_events_say_how_long_before(self):
        before = self.login.read_text()
        SEEN.clear()
        r, text = self.run_cli('events', '--from', '2026-11-26')
        ev = {e['id']: e for e in r['events']}
        self.assertEqual(r['calendar_default_reminders'], [10])
        self.assertEqual((ev['e1']['remind_minutes'], ev['e1']['remind_source'], ev['e1']['remind']), ([10], 'calendar default', 'напомнить за 10 мин (стандартное календаря)'))
        self.assertEqual((ev['e2']['remind_minutes'], ev['e2']['remind']), ([30, 1440], 'напомнить за 30 мин, 1 дн (своё у события)'))
        self.assertEqual((ev['e3']['remind_minutes'], ev['e3']['remind']), ([], 'без напоминаний'))
        self.assertEqual(ev['s1_20261128']['repeat'], ['RRULE:FREQ=WEEKLY;BYDAY=FR'])
        self.assertEqual(ev['s1_20261128']['remind_minutes'], [10])
        self.assertNotIn('gone', ev)
        self.assertEqual({m for m, p in SEEN if p != '/token'}, {'GET'}, 'calendar is only read')
        self.assertTrue(any('timeMin=2026-11-26T00%3A00%3A00Z' in p for _, p in SEEN))
        self.assertEqual(self.login.read_text(), before, 'the login file is never written')
        self.assertNotIn('fake-refresh', text); self.assertNotIn('fake-access', text)

    def test_calendars_with_their_default(self):
        r, _ = self.run_cli('calendars')
        self.assertEqual(r, [{'id': 'primary-id', 'title': 'Мой', 'primary': True, 'default_reminders': [10]}])

    def test_no_login(self):
        os.environ['USER_GOOGLE_EMAIL'] = 'nobody@example.com'
        try:
            with self.assertRaises(SystemExit) as e:
                gcr.main(['calendars'])
            self.assertIn('нужен вход', str(e.exception))
        finally:
            os.environ['USER_GOOGLE_EMAIL'] = 'agent@example.com'


if __name__ == '__main__':
    unittest.main()
