#!/usr/bin/env bash
# Install (first run), build and start MockMan, then open the dashboard.
#   ./mockman.sh
#   MOCKMAN_PORT=4100 ./mockman.sh     # dashboard on another port
#   MOCKMAN_NO_OPEN=1 ./mockman.sh     # do not open the browser
# Each mock is built the first time it is started from the dashboard.
set -euo pipefail
cd "$(dirname "$0")"

command -v node >/dev/null || { echo "Node.js 20+ is required (https://nodejs.org)" >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || { echo "Node 20+ is required, found $(node -v)" >&2; exit 1; }

if [ ! -d node_modules ] || [ package-lock.json -nt node_modules ]; then
  npm ci --no-audit --no-fund
fi
npm run build --silent
exec node dist/host.js
