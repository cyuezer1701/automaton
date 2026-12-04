#!/bin/sh
# Installs (or updates) the Automaton dashboard: a password-protected, read-only web page
# showing status, recent thoughts, agents, AI spend, wallet balance and earnings.
#
#   curl -fsSL https://raw.githubusercontent.com/cyuezer1701/automaton/claude/project-thread-kdrltv/scripts/install-dashboard.sh | sudo sh
#
# Runs as the systemd service "automaton-dashboard" on port 8090 (HTTPS, self-signed).
set -e

BRANCH="${DASHBOARD_BRANCH:-claude/project-thread-kdrltv}"
RAW="https://raw.githubusercontent.com/cyuezer1701/automaton/$BRANCH"
DIR="/opt/automaton-dashboard"
HOME_DIR="/root/.automaton"
PORT="${DASHBOARD_PORT:-8090}"
PWFILE="$HOME_DIR/dashboard-password.txt"

if [ "$(id -u)" != "0" ]; then
  echo "Bitte mit sudo ausfuehren: ... | sudo sh" >&2
  exit 1
fi
if [ ! -f "$HOME_DIR/automaton.json" ] || [ ! -d /opt/automaton/node_modules ]; then
  echo "Automaton ist auf diesem Server noch nicht installiert (/opt/automaton fehlt)." >&2
  exit 1
fi

echo "Dashboard wird installiert ..."
command -v openssl >/dev/null 2>&1 || { apt-get update -y >/dev/null; apt-get install -y openssl >/dev/null; }

mkdir -p "$DIR/tls"
curl -fsSL "$RAW/scripts/dashboard/dashboard.mjs" -o "$DIR/dashboard.mjs.new"
mv "$DIR/dashboard.mjs.new" "$DIR/dashboard.mjs"

umask 077
if [ ! -s "$PWFILE" ]; then
  node -e 'const c=require("crypto"),a="abcdefghjkmnpqrstuvwxyz23456789";const g=()=>Array.from(c.randomBytes(4),b=>a[b%a.length]).join("");console.log(g()+"-"+g()+"-"+g()+"-"+g())' > "$PWFILE"
fi
if [ ! -s "$HOME_DIR/dashboard-api-token.txt" ]; then
  node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))' > "$HOME_DIR/dashboard-api-token.txt"
fi
if [ ! -s "$DIR/tls/cert.pem" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=automaton-dashboard" \
    -keyout "$DIR/tls/key.pem" -out "$DIR/tls/cert.pem" >/dev/null 2>&1
fi

cat > /etc/systemd/system/automaton-dashboard.service <<UNIT
[Unit]
Description=Automaton dashboard (read-only)
After=network-online.target

[Service]
Environment=HOME=/root
Environment=AUTOMATON_HOME=$HOME_DIR
Environment=AUTOMATON_DIR=/opt/automaton
Environment=DASHBOARD_PORT=$PORT
Environment=DASHBOARD_TLS_DIR=$DIR/tls
ExecStart=$(command -v node) $DIR/dashboard.mjs
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT

cat > /usr/local/bin/automaton-dashboard <<HELP
#!/bin/sh
IP=\$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I | cut -d' ' -f1)
echo "Adresse:  https://\$IP:$PORT"
echo "Passwort: \$(cat $PWFILE)"
if [ "\$1" = "claude" ]; then
  echo
  echo "Zugang fuer Claude (nur lesen):"
  echo "API:      https://\$(echo \$IP | tr . -).sslip.io:$PORT/api/claude"
  echo "Token:    \$(cat $HOME_DIR/dashboard-api-token.txt)"
  echo "Neuen Token machen (alter wird ungueltig): sudo automaton-dashboard neuer-token"
fi
if [ "\$1" = "neuer-token" ]; then
  node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))' > $HOME_DIR/dashboard-api-token.txt
  chmod 600 $HOME_DIR/dashboard-api-token.txt
  echo "Neuer Token: \$(cat $HOME_DIR/dashboard-api-token.txt)"
fi
HELP
chmod 755 /usr/local/bin/automaton-dashboard

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow "$PORT/tcp" >/dev/null
fi

systemctl daemon-reload
systemctl enable automaton-dashboard >/dev/null 2>&1
systemctl restart automaton-dashboard
sleep 2
if ! systemctl is-active --quiet automaton-dashboard; then
  echo "Das Dashboard startet nicht. Details:" >&2
  journalctl -u automaton-dashboard -n 20 --no-pager -o cat >&2
  exit 1
fi

echo
echo "Fertig. Dashboard laeuft."
/usr/local/bin/automaton-dashboard
echo
echo "Im Browser kommt beim ersten Mal eine Warnung (eigenes Zertifikat)."
echo "Dort 'Erweitert' und dann 'Weiter zu ...' antippen."
echo "Adresse und Passwort spaeter wieder anzeigen: sudo automaton-dashboard"
echo "Zugang fuer Claude anzeigen: sudo automaton-dashboard claude"
