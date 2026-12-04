#!/bin/sh
# Automaton standalone installer for an existing Ubuntu/Debian server.
#
#   curl -fsSL https://raw.githubusercontent.com/cyuezer1701/automaton/claude/standalone-mode/scripts/install-standalone.sh | sudo sh
#
# Asks for your wallet address, your Claude or OpenAI key and a budget, then installs
# the agent to /opt/automaton and runs it as the systemd service "automaton".
# Use a server that runs nothing else: the agent gets full shell access.
set -e

REPO="https://github.com/cyuezer1701/automaton"
BRANCH="claude/standalone-mode"
DIR="/opt/automaton"
SETTINGS="/root/automaton-settings.json"

say() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
ask() { printf '%s' "$1" > /dev/tty; read -r REPLY < /dev/tty; }

if [ "$(id -u)" != "0" ]; then
  echo "Please run as root (with sudo)." >&2
  exit 1
fi

if [ -f /root/.automaton/automaton.json ]; then
  echo "Automaton is already set up on this server (/root/.automaton exists). Nothing changed." >&2
  exit 1
fi

say "Automaton standalone installer"
echo "The agent will have full shell access to this server."
echo "Only continue on a server that runs nothing else."
ask "Continue? (y/N): "
case "$REPLY" in y|Y|yes|j|J|ja) ;; *) echo "Cancelled."; exit 1 ;; esac

ask "Agent name [Moneta]: "; NAME=${REPLY:-Moneta}

while :; do
  ask "Your wallet address (0x...): "; CREATOR=$(echo "$REPLY" | tr -d ' ')
  echo "$CREATOR" | grep -Eq '^0x[0-9a-fA-F]{40}$' && break
  echo "That is not a valid address (0x followed by 40 characters)."
done

while :; do
  ask "AI key (Claude: sk-ant-..., or OpenAI: sk-...): "; AI_KEY=$(echo "$REPLY" | tr -d ' ')
  case "$AI_KEY" in
    sk-ant-*) PROVIDER=anthropic; break ;;
    sk-*) PROVIDER=openai; break ;;
  esac
  echo "Keys start with sk-ant- (Claude) or sk- (OpenAI)."
done
echo "Provider: $PROVIDER"

ask "Total AI budget in dollars [30]: "; BUDGET=${REPLY:-30}
ask "Max AI spend per day in dollars [5]: "; DAILY=${REPLY:-5}

say "Installing Node.js and git (if needed)..."
NODE_MAJOR=$(node -e 'process.stdout.write(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 20 ]; then
  apt-get update -y
  apt-get install -y curl ca-certificates
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
command -v git >/dev/null 2>&1 || apt-get install -y git
command -v make >/dev/null 2>&1 || apt-get install -y build-essential

say "Downloading and building Automaton..."
rm -rf "$DIR"
git clone --depth 1 -b "$BRANCH" "$REPO" "$DIR"
cd "$DIR"
corepack enable >/dev/null 2>&1 || npm install -g pnpm
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm install --frozen-lockfile
pnpm build

say "Writing settings..."
PUBLIC_IP=$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)
umask 077
NAME="$NAME" CREATOR="$CREATOR" AI_KEY="$AI_KEY" PROVIDER="$PROVIDER" BUDGET="$BUDGET" DAILY="$DAILY" PUBLIC_IP="$PUBLIC_IP" \
node -e '
const e = process.env;
const toCents = (v, d) => { const n = Math.round(parseFloat(String(v).replace(",", ".")) * 100); return n > 0 ? n : d; };
const s = {
  name: e.NAME,
  creatorAddress: e.CREATOR,
  [e.PROVIDER === "anthropic" ? "anthropicApiKey" : "openaiApiKey"]: e.AI_KEY,
  budgetCents: toCents(e.BUDGET, 3000),
  maxInferenceDailyCents: toCents(e.DAILY, 500),
  genesisPrompt: require("fs").readFileSync("scripts/genesis-prompt.txt", "utf8").trim(),
};
if (e.PUBLIC_IP) s.publicHost = e.PUBLIC_IP;
require("fs").writeFileSync(process.argv[1], JSON.stringify(s), { mode: 0o600 });
' "$SETTINGS"

HOME=/root node dist/index.js --setup-standalone "$SETTINGS"

say "Creating the service..."
cat > /etc/systemd/system/automaton.service <<EOF
[Unit]
Description=Automaton agent (standalone)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$DIR
Environment=HOME=/root
ExecStart=$(command -v node) $DIR/dist/index.js --run
Restart=on-failure
RestartSec=60

[Install]
WantedBy=multi-user.target
EOF

cat > /usr/local/bin/automaton-status <<'EOF'
#!/bin/sh
cd /opt/automaton && HOME=/root node dist/index.js --status 2>&1 | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const l of d.split("\n")){try{console.log(JSON.parse(l).message)}catch{if(l)console.log(l)}}})'
echo
systemctl --no-pager --lines=0 status automaton | head -3
echo
journalctl -u automaton -n 15 --no-pager -o cat
EOF
chmod 755 /usr/local/bin/automaton-status

systemctl daemon-reload
systemctl enable --now automaton

WALLET=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.automaton/automaton.json")).walletAddress)')
say "Done. Automaton is running."
echo "Agent wallet (Base): $WALLET"
echo "Status:   automaton-status"
echo "Live log: journalctl -u automaton -f"
echo "Stop:     systemctl stop automaton"
