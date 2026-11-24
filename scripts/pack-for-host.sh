#!/bin/bash
# Pack the catalog for a BB on a server that cannot read this private repository (an employee's own BB) and may have
# no npm registry at hand. `bb plugin install <folder>` builds the plugin from its sources (bb.server ./server.ts), so
# the archive holds the sources, package.json and lock, the installed dependencies (node_modules, production ones plus
# the plugin SDK the build needs), and the skill and docs. No settings, sources or grants travel with it.
#
#   scripts/pack-for-host.sh [out-dir]        → <out-dir>/bb-tool-catalog-<version>-<commit>.tar.gz and .sha256
#
# The script checks the archive the way the target will use it: unpacks it into an empty folder and runs
# `bb plugin build` there without network access to the repository.
#
# On the target server (as the BB user):
#   mkdir -p ~/bb-plugins/tool-catalog && tar -xzf bb-tool-catalog-*.tar.gz -C ~/bb-plugins/tool-catalog
#   bb plugin install ~/bb-plugins/tool-catalog --yes
#   bb plugin config tool-catalog set adminProjects '["<the employee DM project name>"]'
# Update: unpack the new archive over the same folder, then `bb plugin reload tool-catalog`.
# Agent threads started before the install do not get the catalog tools; new threads do (old ones: `bb tools …`).
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$here/out}
cd "$here"
[ -z "$(git status --porcelain -- ':!out')" ] || { echo "uncommitted changes: commit first" >&2; exit 1; }
version=$(node -p 'require("./package.json").version')
commit=$(git rev-parse --short HEAD)
stage=$(mktemp -d "${TMPDIR:-/tmp}/tool-catalog-pack.XXXXXX")
trap 'rm -rf "$stage"' EXIT
git archive HEAD | tar -x -C "$stage"
rm -rf "$stage/scripts" "$stage/test-fixtures" "$stage"/*.test.mjs
(cd "$stage" && npm ci --no-audit --no-fund >/dev/null && npm prune --omit=dev --no-audit --no-fund >/dev/null \
  && npm install --no-save --no-audit --no-fund "@get-bb/plugin-sdk@$(node -p 'require("./package.json").devDependencies["@get-bb/plugin-sdk"]')" >/dev/null)
(cd "$stage" && bb plugin build . >/dev/null)
for f in dist/server.js dist/host.js dist/app.js; do [ -s "$stage/$f" ] || { echo "missing $f after build" >&2; exit 1; }; done
mkdir -p "$out"
name=bb-tool-catalog-$version-$commit.tar.gz
tar -czf "$out/$name" -C "$stage" .
# The check: a fresh unpack builds offline.
check=$(mktemp -d "${TMPDIR:-/tmp}/tool-catalog-check.XXXXXX")
tar -xzf "$out/$name" -C "$check"
# Every file the manifest names must be in the archive (the stand's «manifest points at a missing file»).
(cd "$check" && node -e '
  const fs = require("fs"); const m = require("./package.json").bb; const missing = [];
  for (const k of ["server", "app", "host"]) if (m[k] && !fs.existsSync(m[k])) missing.push(k + ": " + m[k]);
  for (const d of m.skills ?? []) if (!fs.existsSync(d)) missing.push("skills: " + d);
  for (const d of ["node_modules/zod", "node_modules/@modelcontextprotocol/sdk", "node_modules/smol-toml"]) if (!fs.existsSync(d)) missing.push(d);
  if (missing.length) { console.error("missing in the archive: " + missing.join(", ")); process.exit(1); }') \
  || { rm -rf "$check"; exit 1; }
(cd "$check" && rm -rf dist && npm_config_offline=true bb plugin build . >/dev/null) || { rm -rf "$check"; echo "the archive does not build" >&2; exit 1; }
rm -rf "$check"
(cd "$out" && sha256sum "$name" > "$name.sha256")
echo "$out/$name"
