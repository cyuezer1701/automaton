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
if [ ! -e "$HOME_DIR/dashboard-exclude.txt" ]; then
  # USDC from these addresses is not counted as revenue (one address per line).
  printf '%s\n' "# Moneta test wallet (self-test payments)" "0xaA6FeFEeC2F0e88170Ef839CF5c8f00E28C95E62" > "$HOME_DIR/dashboard-exclude.txt"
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
if systemctl is-active --quiet caddy-dashboard; then echo "Adresse:  https://\$(echo \$IP | tr . -).sslip.io"; else echo "Adresse:  https://\$IP:$PORT"; fi
echo "Passwort: \$(cat $PWFILE)"
if [ "\$1" = "claude" ]; then
  echo
  echo "Zugang fuer Claude (nur lesen):"
  if systemctl is-active --quiet caddy-dashboard; then
    echo "API:      https://\$(echo \$IP | tr . -).sslip.io/api/claude"
  else
    echo "API:      https://\$(echo \$IP | tr . -).sslip.io:$PORT/api/claude"
  fi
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

# ── Real HTTPS on port 443 (Let's Encrypt via Caddy) ─────────────────
# Gives a proper certificate (no browser warning) at https://<ip-with-dashes>.sslip.io
# Skipped if something else already uses port 443 or HTTPS=0 is set.
PUBLIC_IP=$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)
HOSTNAME_SSLIP=""
CADDY_OK=0
if [ "${HTTPS:-1}" = "1" ] && [ -n "$PUBLIC_IP" ]; then
  HOSTNAME_SSLIP="$(echo "$PUBLIC_IP" | tr . -).sslip.io"
  if ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq '[:.]443$' && ! systemctl is-active --quiet caddy-dashboard; then
    echo "Port 443 ist schon belegt, echtes HTTPS wird uebersprungen (Dashboard bleibt auf Port $PORT)."
  else
    CADDY_VERSION=2.8.4
    case "$(uname -m)" in x86_64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) ARCH="" ;; esac
    if [ -n "$ARCH" ] && [ ! -x /usr/local/bin/caddy ]; then
      echo "Lade Caddy $CADDY_VERSION (fuer echtes HTTPS) ..."
      TMP=$(mktemp -d)
      BASE="https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION"
      curl -fsSL "$BASE/caddy_${CADDY_VERSION}_linux_${ARCH}.tar.gz" -o "$TMP/caddy.tgz"
      curl -fsSL "$BASE/caddy_${CADDY_VERSION}_checksums.txt" -o "$TMP/sums.txt"
      WANT=$(grep "caddy_${CADDY_VERSION}_linux_${ARCH}.tar.gz\$" "$TMP/sums.txt" | cut -d' ' -f1)
      HAVE=$(sha512sum "$TMP/caddy.tgz" | cut -d' ' -f1)
      if [ -n "$WANT" ] && [ "$WANT" = "$HAVE" ]; then
        tar -xzf "$TMP/caddy.tgz" -C "$TMP" caddy && install -m 755 "$TMP/caddy" /usr/local/bin/caddy
      else
        echo "Caddy-Pruefsumme stimmt nicht, echtes HTTPS wird uebersprungen."
      fi
      rm -rf "$TMP"
    fi
    if [ -x /usr/local/bin/caddy ]; then
      mkdir -p /etc/caddy-dashboard/sites /var/lib/caddy-dashboard
      # Other services can add their own site blocks here; this installer never touches them.
      [ -e /etc/caddy-dashboard/sites/00-keep.caddy ] || echo "# extra Caddy site blocks go into this folder" > /etc/caddy-dashboard/sites/00-keep.caddy
      cat > /etc/caddy-dashboard/Caddyfile <<CADDY
{
	auto_https disable_redirects
	cert_issuer acme {
		disable_http_challenge
	}
}

import /etc/caddy-dashboard/sites/*.caddy

$HOSTNAME_SSLIP {
	reverse_proxy https://127.0.0.1:$PORT {
		transport http {
			tls_insecure_skip_verify
		}
	}
}
CADDY
      cat > /etc/systemd/system/caddy-dashboard.service <<UNIT
[Unit]
Description=HTTPS front for the Automaton dashboard (Caddy)
After=network-online.target automaton-dashboard.service

[Service]
Environment=XDG_DATA_HOME=/var/lib/caddy-dashboard
Environment=XDG_CONFIG_HOME=/var/lib/caddy-dashboard
ExecStart=/usr/local/bin/caddy run --config /etc/caddy-dashboard/Caddyfile --adapter caddyfile
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT
      if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
        ufw allow 443/tcp >/dev/null
      fi
      CADDY_OK=1
    fi
  fi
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

if [ "$CADDY_OK" = "1" ]; then
  systemctl enable caddy-dashboard >/dev/null 2>&1
  systemctl restart caddy-dashboard
  echo "Hole Zertifikat fuer https://$HOSTNAME_SSLIP ..."
  OK=0
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18; do
    if curl -fsS --max-time 5 -o /dev/null --resolve "$HOSTNAME_SSLIP:443:127.0.0.1" "https://$HOSTNAME_SSLIP/login" 2>/dev/null; then OK=1; break; fi
    sleep 5
  done
  if [ "$OK" = "1" ]; then
    echo "Echtes HTTPS laeuft: https://$HOSTNAME_SSLIP (ohne Browser-Warnung)"
  else
    echo "Echtes HTTPS noch nicht erreichbar. Meist ist Port 443 in der Infomaniak-Firewall zu."
    echo "Port 443 (TCP) freigeben, dann klappt es von selbst. Details: journalctl -u caddy-dashboard -n 30"
  fi
fi

echo
echo "Fertig. Dashboard laeuft."
/usr/local/bin/automaton-dashboard
echo
echo "Im Browser kommt beim ersten Mal eine Warnung (eigenes Zertifikat)."
echo "Dort 'Erweitert' und dann 'Weiter zu ...' antippen."
echo "Adresse und Passwort spaeter wieder anzeigen: sudo automaton-dashboard"
echo "Zugang fuer Claude anzeigen: sudo automaton-dashboard claude"
