#!/usr/bin/env bash
# Set up and start MockMan, then open the dashboard.
#
#   ./mockman.sh                 # asks for the dashboard port and the tunnel, installs what the tunnel needs, starts
#   MOCKMAN_YES=1 ./mockman.sh   # no questions: last answers (or defaults), and installs without asking
#   MOCKMAN_PORT=4100 MOCKMAN_TUNNEL=tailscale ./mockman.sh   # answers given up front are not asked again
#   MOCKMAN_NO_OPEN=1 ./mockman.sh                            # do not open the browser
#
# Tunnel: tailscale (Tailscale Funnel, fixed https://<machine>.<tailnet>.ts.net URL),
#         cloudflare (Cloudflare quick tunnel, random URL, no account) or none (local only).
# Answers are saved in data/setup.env and offered as defaults next time.
# Each mock is built the first time it is started from the dashboard.
set -euo pipefail

# Run from the URL (curl ... | bash): there is no checkout next to the script, so clone or
# update MockMan in $MOCKMAN_HOME (default ~/mockman) and run its own copy, asking on the terminal.
if [ ! -f "$(dirname "$0")/src/host.ts" ]; then
  home="${MOCKMAN_HOME:-$HOME/mockman}"
  command -v git >/dev/null || { echo "ERROR: git is required to install MockMan" >&2; exit 1; }
  if [ -d "$home/.git" ]; then
    echo "==> Updating MockMan in $home"
    git -C "$home" pull --ff-only
  else
    echo "==> Installing MockMan in $home"
    git clone --depth 1 https://github.com/SahilKumarGit/Mock-Man.git "$home"
  fi
  if [ -r /dev/tty ] && { : < /dev/tty; } 2>/dev/null; then exec bash "$home/mockman.sh" "$@" < /dev/tty; fi
  exec bash "$home/mockman.sh" "$@"
fi
cd "$(dirname "$0")"

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mNote:\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

INTERACTIVE=false
[ -t 0 ] && [ -z "${MOCKMAN_YES:-}" ] && INTERACTIVE=true

# ask "Question" default -> answer (the default when not interactive or the answer is empty)
ask() {
  local answer=""
  if $INTERACTIVE; then read -r -p "$1 [$2]: " answer || true; fi
  echo "${answer:-$2}"
}
# confirm "Question" -> success for yes (default yes; always yes when not interactive)
confirm() {
  $INTERACTIVE || return 0
  local answer=""
  read -r -p "$1 [Y/n]: " answer || true
  [[ ! "$answer" =~ ^[Nn] ]]
}

# ---------------------------------------------------------------- node
command -v node >/dev/null || die "Node.js 20+ is required (https://nodejs.org)"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || die "Node 20+ is required, found $(node -v)"

# ---------------------------------------------------------------- questions
SETUP=data/setup.env
SAVED_PORT=""
SAVED_TUNNEL=""
if [ -f "$SETUP" ]; then
  SAVED_PORT="$(grep -E '^MOCKMAN_PORT=[0-9]+$' "$SETUP" | cut -d= -f2 || true)"
  SAVED_TUNNEL="$(grep -E '^MOCKMAN_TUNNEL=(tailscale|cloudflare|none)$' "$SETUP" | cut -d= -f2 || true)"
fi

PORT="${MOCKMAN_PORT:-}"
while :; do
  [ -n "$PORT" ] || PORT="$(ask "Dashboard port" "${SAVED_PORT:-4000}")"
  if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
    $INTERACTIVE || die "Port must be a number from 1024 to 65535, got \"$PORT\""
    warn "Port must be a number from 1024 to 65535."; PORT=""; continue
  fi
  if node -e 'const s=require("net").createServer();s.once("error",()=>process.exit(1));s.listen(+process.argv[1],"127.0.0.1",()=>s.close())' "$PORT"; then break; fi
  $INTERACTIVE || die "Port $PORT is already in use. Set MOCKMAN_PORT to another port."
  warn "Port $PORT is already in use. Pick another one."; PORT=""
done

TUNNEL="${MOCKMAN_TUNNEL:-}"
if [ -z "$TUNNEL" ]; then
  case "${SAVED_TUNNEL:-tailscale}" in tailscale) def=1 ;; cloudflare) def=2 ;; *) def=3 ;; esac
  if $INTERACTIVE; then
    echo "Tunnel for sharing mocks with the cloud:"
    echo "  1) Tailscale Funnel  - fixed https://<machine>.<tailnet>.ts.net URL (needs a free Tailscale account)"
    echo "  2) Cloudflare        - quick tunnel, random URL on every restart, no account"
    echo "  3) None              - local only"
  fi
  case "$(ask "Choose 1, 2 or 3" "$def")" in
    1|tailscale) TUNNEL=tailscale ;;
    2|cloudflare) TUNNEL=cloudflare ;;
    3|none) TUNNEL=none ;;
    *) die "Choose 1, 2 or 3" ;;
  esac
fi
[[ "$TUNNEL" =~ ^(tailscale|cloudflare|none)$ ]] || die "MOCKMAN_TUNNEL must be tailscale, cloudflare or none, got \"$TUNNEL\""

mkdir -p data
printf 'MOCKMAN_PORT=%s\nMOCKMAN_TUNNEL=%s\n' "$PORT" "$TUNNEL" > "$SETUP"

# ---------------------------------------------------------------- tunnel tools
OS="$(uname -s)"
has_brew() { command -v brew >/dev/null; }

tailscale_bin() {
  command -v tailscale 2>/dev/null && return
  [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && echo /Applications/Tailscale.app/Contents/MacOS/Tailscale
  return 0
}
tailscale_state() { "$1" status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(j.BackendState+" "+(Object.keys(j.Self?.CapMap||{}).includes("funnel")?"funnel":"nofunnel"))}catch{console.log("Unavailable nofunnel")}})'; }

setup_tailscale() {
  local ts
  ts="$(tailscale_bin)"
  if [ -z "$ts" ]; then
    confirm "Tailscale is not installed. Install it now?" || die "Tailscale is needed for this tunnel. See README: Share publicly."
    if [ "$OS" = Darwin ]; then
      has_brew || die "Install Homebrew (https://brew.sh) or the Tailscale app (https://tailscale.com/download/mac), then run ./mockman.sh again."
      say "Installing Tailscale with Homebrew"
      brew install tailscale
      say "Starting the Tailscale service (asks for your password)"
      sudo brew services start tailscale
    elif [ "$OS" = Linux ]; then
      say "Installing Tailscale with its official script (asks for your password)"
      curl -fsSL https://tailscale.com/install.sh | sh
    else
      die "Install Tailscale from https://tailscale.com/download, then run ./mockman.sh again."
    fi
    ts="$(tailscale_bin)"
    [ -n "$ts" ] || die "Tailscale was installed but its command was not found. Open a new terminal and run ./mockman.sh again."
  fi
  local state
  state="$(tailscale_state "$ts")"
  if [[ "$state" != Running* ]]; then
    say "Signing in to Tailscale: open the link it prints and log in"
    if [ "$OS" = Linux ]; then sudo "$ts" up; else "$ts" up; fi
    state="$(tailscale_state "$ts")"
  fi
  [[ "$state" == Running* ]] || die "Tailscale is not connected (state: ${state%% *}). Open Tailscale, sign in, then run ./mockman.sh again."
  if [[ "$state" != *" funnel" ]]; then
    warn "Funnel is not allowed for this machine yet. The first time you share, the card shows a link to turn it on,"
    warn "or turn on HTTPS certificates and Funnel in the Tailscale admin console (see README: Share publicly)."
  fi
  say "Tailscale ready: https://$("$ts" status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,"")))')"
}

setup_cloudflare() {
  if command -v cloudflared >/dev/null || [ -x data/bin/cloudflared ]; then say "cloudflared ready"; return; fi
  if [ "$OS" = Darwin ] && has_brew && confirm "cloudflared is not installed. Install it with Homebrew?"; then
    brew install cloudflared
  else
    say "cloudflared will be downloaded into data/bin/ the first time you share a mock"
  fi
}

case "$TUNNEL" in
  tailscale) setup_tailscale ;;
  cloudflare) setup_cloudflare ;;
  none) say "Sharing is off: mocks are reachable from this machine only" ;;
esac

# ---------------------------------------------------------------- build and start
if [ ! -d node_modules ] || [ package-lock.json -nt node_modules ]; then
  say "Installing dependencies"
  npm ci --no-audit --no-fund
fi
npm run build --silent
export MOCKMAN_PORT="$PORT" MOCKMAN_TUNNEL="$TUNNEL"
exec node dist/host.js
