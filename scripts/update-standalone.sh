#!/bin/sh
# Update an installed standalone automaton to the latest code and restart it.
#
#   curl -fsSL https://raw.githubusercontent.com/cyuezer1701/automaton/claude/standalone-mode/scripts/update-standalone.sh | sudo sh
# With a new monthly budget ($100) and daily cap ($3):
#   curl -fsSL .../update-standalone.sh | sudo BUDGET=100 DAILY=3 sh
set -e
DIR="/opt/automaton"
BRANCH="${BRANCH:-claude/standalone-mode}"

if [ "$(id -u)" != "0" ]; then
  echo "Please run with sudo." >&2
  exit 1
fi
if [ ! -d "$DIR/.git" ]; then
  echo "Automaton is not installed in $DIR. Run install-standalone.sh first." >&2
  exit 1
fi

echo "Updating Automaton..."
cd "$DIR"
git fetch --depth 1 origin "$BRANCH"
git reset --hard FETCH_HEAD
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm install --frozen-lockfile
pnpm build
install -m 755 scripts/automaton-status.sh /usr/local/bin/automaton-status
install -m 755 scripts/automaton-message.sh /usr/local/bin/automaton-message
# Optional: MODEL=<modelId> sets the main model (e.g. claude-sonnet-5-5).
if [ -n "$MODEL" ]; then
  HOME=/root node dist/index.js --set-model "$MODEL" 2>&1 | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const l of d.split("\n")){try{console.log(JSON.parse(l).message)}catch{if(l)console.log(l)}}})'
fi

# Optional: BUDGET=<monthly $> DAILY=<daily $> sets a monthly AI budget.
if [ -n "$BUDGET" ]; then
  HOME=/root node dist/index.js --set-budget "$BUDGET" ${DAILY:-} 2>&1 | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const l of d.split("\n")){try{console.log(JSON.parse(l).message)}catch{if(l)console.log(l)}}})'
fi

# Optional: WORKERS=<n> (parallel worker agents) and MAXSLEEP=<seconds> (longest self-chosen sleep).
if [ -n "$WORKERS" ]; then
  HOME=/root node dist/index.js --set-workers "$WORKERS" 2>&1 | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const l of d.split("\n")){try{console.log(JSON.parse(l).message)}catch{if(l)console.log(l)}}})'
fi
if [ -n "$MAXSLEEP" ]; then
  HOME=/root node dist/index.js --set-max-sleep "$MAXSLEEP" 2>&1 | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const l of d.split("\n")){try{console.log(JSON.parse(l).message)}catch{if(l)console.log(l)}}})'
fi
systemctl restart automaton
echo
echo "Updated and restarted. Check with: automaton-status"
