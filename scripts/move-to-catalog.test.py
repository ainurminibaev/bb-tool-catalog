"""Tests for move-to-catalog.py on made-up settings (no real servers, keys or accounts)."""
import importlib.util
import json
import os
import tempfile
import tomllib
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('mtc', Path(__file__).with_name('move-to-catalog.py'))
mtc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mtc)

CODEX = '''model = "gpt-x"

[mcp_servers.google-workspace]
command = "vallis-secret"
args = ["run", "GOOGLE_OAUTH_CLIENT_ID", "--", "uvx", "workspace-mcp"]

[mcp_servers.google-workspace.env]
WORKSPACE_MCP_CREDENTIALS_DIR = "/home/agent/.secrets/google"

[mcp_servers."google-sheets"]
command = "uvx"
args = ["mcp-google-sheets"]
env = { SECRET_VALUE = "do-not-print-me" }

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"

[profiles.fast]
model = "gpt-y"
'''


class MoveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.codex = self.tmp / 'codex' / 'config.toml'
        self.codex.parent.mkdir()
        self.codex.write_text(CODEX)
        self.project = self.tmp / 'dm'
        (self.project / '.bb').mkdir(parents=True)
        (self.project / '.mcp.json').write_text(json.dumps({'mcpServers': {'other': {'command': 'x'}}}))
        self.backups = self.tmp / 'backups'

    def run_main(self, *extra):
        return mtc.main(['--project', str(self.project), '--codex-config', str(self.codex),
                         '--backup-root', str(self.backups), *extra])

    def test_move_and_rollback(self):
        self.assertEqual(self.run_main('--server', 'google-workspace', '--server', 'google-sheets'), 0)
        left = tomllib.loads(self.codex.read_text())
        self.assertEqual(set(left['mcp_servers']), {'tracker'})
        self.assertEqual(left['profiles']['fast']['model'], 'gpt-y')
        catalog = self.project / '.bb/tool-sources.json'
        self.assertEqual(oct(catalog.stat().st_mode & 0o777), '0o600')
        servers = json.loads(catalog.read_text())['mcpServers']
        self.assertEqual(servers['google-workspace']['command'], 'vallis-secret')
        self.assertEqual(servers['google-workspace']['env']['WORKSPACE_MCP_CREDENTIALS_DIR'], '/home/agent/.secrets/google')
        self.assertEqual(servers['google-sheets']['env']['SECRET_VALUE'], 'do-not-print-me')
        (backup,) = list(self.backups.iterdir())
        mtc.main(['--rollback', str(backup)])
        self.assertEqual(self.codex.read_text(), CODEX)
        self.assertFalse(catalog.exists())

    def test_http_server_mapping(self):
        self.run_main('--server', 'tracker')
        entry = json.loads((self.project / '.bb/tool-sources.json').read_text())['mcpServers']['tracker']
        self.assertEqual(entry, {'type': 'http', 'url': 'https://tracker.example/mcp',
                                 'headers': {'Authorization': 'Bearer ${TRACKER_TOKEN}'}})

    def test_dry_run_changes_nothing_and_prints_no_values(self):
        import contextlib, io
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.run_main('--server', 'google-sheets', '--dry-run')
        self.assertEqual(self.codex.read_text(), CODEX)
        self.assertNotIn('do-not-print-me', out.getvalue())
        self.assertFalse((self.project / '.bb/tool-sources.json').exists())

    def test_missing_server_fails(self):
        self.assertEqual(self.run_main('--server', 'nope'), 1)


if __name__ == '__main__':
    unittest.main()
