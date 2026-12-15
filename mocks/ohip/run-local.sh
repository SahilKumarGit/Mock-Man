#!/usr/bin/env bash
# Run the OHIP mock on this machine and (optionally) expose it publicly.
#
#   ./run-local.sh                    # local + public URL via Cloudflare quick tunnel (no account needed)
#   TUNNEL=ngrok ./run-local.sh       # use ngrok instead (needs `ngrok config add-authtoken <token>` once)
#   TUNNEL=none ./run-local.sh        # local only
#
# Any mock setting can be passed as an env var, e.g.
#   PORT=4000 SEED_COUNT=200 CHAIN_CODE=MYCHAIN APP_KEY=secret STRICT_AUTH=true ./run-local.sh
#
# Data is saved in SQLite (./data/ohip-mock.sqlite) and survives restarts.
#   FRESH=true ./run-local.sh        # start from a new database
#   DB_PATH=off ./run-local.sh       # memory only
#
# Works on macOS and Linux (and WSL / Git Bash on Windows). Needs Node 20+.
set -euo pipefail

cd "$(dirname "$0")"
PORT="${PORT:-3000}"
TUNNEL="${TUNNEL:-cloudflared}"
APP_KEY="${APP_KEY:-mock-app-key}"
CHAIN_CODE="${CHAIN_CODE:-OHIPCHAIN}"
BIN_DIR="$PWD/.bin"
LOG_DIR="$PWD/.logs"
mkdir -p "$BIN_DIR" "$LOG_DIR"
export PORT APP_KEY CHAIN_CODE

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- node
command -v node >/dev/null || die "Node.js 20+ is required (https://nodejs.org)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || die "Node 20+ is required, found $(node -v)"

if [ ! -d node_modules ] || [ package-lock.json -nt node_modules ]; then
  say "Installing dependencies"
  npm ci --include=dev --no-audit --no-fund
fi
say "Building"
npm run build --silent

DB_PATH="${DB_PATH:-./data/ohip-mock.sqlite}"
export DB_PATH
if [ "${FRESH:-false}" = "true" ] && [ "$DB_PATH" != "off" ]; then
  say "FRESH=true: removing $DB_PATH"
  rm -f "$DB_PATH" "$DB_PATH-wal" "$DB_PATH-shm"
fi

# ---------------------------------------------------------------- cleanup
PIDS=()
cleanup() {
  trap - EXIT INT TERM
  say "Stopping"
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# ---------------------------------------------------------------- server
if curl -fs "http://localhost:$PORT/mock/api/info" >/dev/null 2>&1; then
  die "Something is already listening on port $PORT. Stop it or use PORT=xxxx"
fi
say "Starting mock on port $PORT (log: .logs/server.log)"
node dist/server.js >"$LOG_DIR/server.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 50); do
  curl -fs "http://localhost:$PORT/mock/api/info" >/dev/null 2>&1 && break
  sleep 0.2
done
curl -fs "http://localhost:$PORT/mock/api/info" >/dev/null 2>&1 || { tail -20 "$LOG_DIR/server.log"; die "Server did not start"; }

KEY_HASH="$(node -e 'console.log(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$APP_KEY")"

# ---------------------------------------------------------------- tunnel
get_cloudflared() {
  if command -v cloudflared >/dev/null; then command -v cloudflared; return; fi
  if [ -x "$BIN_DIR/cloudflared" ]; then echo "$BIN_DIR/cloudflared"; return; fi
  local os arch url
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$arch" in x86_64|amd64) arch=amd64 ;; arm64|aarch64) arch=arm64 ;; *) die "Unsupported CPU $arch; install cloudflared yourself" ;; esac
  say "Downloading cloudflared ($os-$arch) into .bin/" >&2
  case "$os" in
    linux)
      url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$arch"
      curl -fsSL "$url" -o "$BIN_DIR/cloudflared" ;;
    darwin)
      url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-$arch.tgz"
      curl -fsSL "$url" | tar -xz -C "$BIN_DIR" ;;
    *) die "Install cloudflared manually: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/" ;;
  esac
  chmod +x "$BIN_DIR/cloudflared"
  echo "$BIN_DIR/cloudflared"
}

PUBLIC=""
case "$TUNNEL" in
  cloudflared)
    CF="$(get_cloudflared)"
    say "Opening Cloudflare quick tunnel (log: .logs/tunnel.log)"
    "$CF" tunnel --no-autoupdate --url "http://localhost:$PORT" >"$LOG_DIR/tunnel.log" 2>&1 &
    TUNNEL_PID=$!
    PIDS+=($TUNNEL_PID)
    for _ in $(seq 1 60); do
      PUBLIC="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG_DIR/tunnel.log" | grep -v '://api\.' | head -1 || true)"
      [ -n "$PUBLIC" ] && break
      kill -0 "$TUNNEL_PID" 2>/dev/null || break
      sleep 0.5
    done
    [ -n "$PUBLIC" ] || { tail -5 "$LOG_DIR/tunnel.log"; die "Tunnel did not come up (is trycloudflare.com reachable from this network?)"; }
    ;;
  ngrok)
    command -v ngrok >/dev/null || die "Install ngrok (https://ngrok.com/download) and run: ngrok config add-authtoken <token>"
    say "Opening ngrok tunnel (log: .logs/tunnel.log)"
    ngrok http "$PORT" --log stdout >"$LOG_DIR/tunnel.log" 2>&1 &
    PIDS+=($!)
    for _ in $(seq 1 60); do
      PUBLIC="$(curl -fs http://127.0.0.1:4040/api/tunnels 2>/dev/null | grep -o '"public_url":"https://[^"]*' | head -1 | cut -d'"' -f4 || true)"
      [ -n "$PUBLIC" ] && break
      sleep 0.5
    done
    [ -n "$PUBLIC" ] || { tail -20 "$LOG_DIR/tunnel.log"; die "ngrok did not come up"; }
    ;;
  none) ;;
  *) die "TUNNEL must be cloudflared, ngrok or none" ;;
esac

# ---------------------------------------------------------------- summary
WS_PUBLIC="${PUBLIC/https:/wss:}"
cat <<EOF

  OHIP mock is running
  ───────────────────────────────────────────────────────────────
  Local UI        http://localhost:$PORT/
  Local REST      http://localhost:$PORT
  Local stream    ws://localhost:$PORT/subscriptions?key=$KEY_HASH
EOF
if [ -n "$PUBLIC" ]; then
cat <<EOF
  Public UI       $PUBLIC/
  Public REST     $PUBLIC
  Public stream   $WS_PUBLIC/subscriptions?key=$KEY_HASH
EOF
fi
cat <<EOF
  Subprotocol     graphql-transport-ws
  Chain code      $CHAIN_CODE
  App key         $APP_KEY
  Credentials     STRICT_AUTH=${STRICT_AUTH:-false} (see the Stream & chaos tab, or toggle it there)
  ───────────────────────────────────────────────────────────────
  Database        $DB_PATH
  Ctrl+C to stop. Data is kept in the database between runs (FRESH=true to start over).

EOF
[ -n "$PUBLIC" ] && [ "${STRICT_AUTH:-false}" != "true" ] && printf '\033[1;33mNote:\033[0m the public URL accepts any token. Use STRICT_AUTH=true (and set APP_KEY, OAUTH_CLIENT_SECRET, OAUTH_PASSWORD) to require credentials.\n\n'

wait "${PIDS[0]}"
