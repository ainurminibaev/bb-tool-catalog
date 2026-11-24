#!/bin/bash
# Pack the catalog for a BB on a server that cannot read this private repository (an employee's own BB).
# The archive holds what `bb plugin install <folder>` needs: package.json, the built dist/ (bundles carry their
# dependencies; only node built-ins and the BB plugin SDK stay outside), the skill and the docs. No settings, sources
# or grants travel with it: the target BB builds its own catalog from its own projects.
#
#   scripts/pack-for-host.sh [out-dir]        → <out-dir>/bb-tool-catalog-<version>-<commit>.tar.gz and .sha256
#
# On the target server (as the BB user):
#   mkdir -p ~/bb-plugins/tool-catalog && tar -xzf bb-tool-catalog-*.tar.gz -C ~/bb-plugins/tool-catalog
#   bb plugin install ~/bb-plugins/tool-catalog --yes
#   bb plugin config tool-catalog set adminProjects '["<the employee DM project name>"]'
# Update: unpack the new archive over the same folder, then `bb plugin reload tool-catalog`.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$here/out}
cd "$here"
[ -z "$(git status --porcelain -- ':!out')" ] || { echo "uncommitted changes: commit first" >&2; exit 1; }
version=$(node -p 'require("./package.json").version')
commit=$(git rev-parse --short HEAD)
npm ci --no-audit --no-fund >/dev/null
bb plugin build . >/dev/null
for f in dist/server.js dist/host.js dist/app.js; do [ -s "$f" ] || { echo "missing $f after build" >&2; exit 1; }; done
# A bundle must not import packages the target lacks (node_modules is not shipped).
if grep -ohE 'from ?"[^"]+"' dist/server.js dist/host.js | grep -vE '"(node:[^"]+|@get-bb/plugin-sdk[^"]*)"' | sort -u | grep .; then
  echo "bundles import packages that are not shipped" >&2; exit 1
fi
mkdir -p "$out"
name=bb-tool-catalog-$version-$commit.tar.gz
tar -czf "$out/$name" package.json README.md dist skills docs
(cd "$out" && sha256sum "$name" > "$name.sha256")
echo "$out/$name"
