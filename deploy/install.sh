#!/usr/bin/env bash
# Garnish Hunt OMS — one-command install / upgrade for Ubuntu or Debian (Contabo VPS).
#   curl -fsSL https://raw.githubusercontent.com/johans23u-coder/newbillgh/oms-v2/deploy/install.sh | sudo bash
# Safe to run again: it upgrades the app and keeps data/ and .env.
set -euo pipefail

BRANCH="${BRANCH:-oms-v2}"
REPO="https://github.com/johans23u-coder/newbillgh"
APP="${APP:-/opt/garnish-billing}"
SVC=garnish-billing
RUNUSER=garnish

say()  { printf '\n\033[1;35m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!!  %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31mXX  %s\033[0m\n' "$*"; exit 1; }
ask()  { local q="$1" def="${2:-}" a; if [ -n "$def" ]; then read -r -p "$q [$def]: " a </dev/tty || true; echo "${a:-$def}"; else read -r -p "$q: " a </dev/tty || true; echo "$a"; fi; }
asks() { local a; read -r -s -p "$1: " a </dev/tty || true; echo >&2; echo "$a"; }

[ "$(id -u)" -eq 0 ] || die "Run as root: put sudo in front."
command -v apt-get >/dev/null || die "This script needs Ubuntu or Debian."

UPGRADE=0; [ -d "$APP/.git" ] && UPGRADE=1
OLDPORT=""; [ -f "$APP/.env" ] && OLDPORT="$(grep -E '^PORT=' "$APP/.env" | tail -1 | cut -d= -f2 || true)"
OLDURL="";  [ -f "$APP/.env" ] && OLDURL="$(grep -E '^PUBLIC_URL=' "$APP/.env" | tail -1 | cut -d= -f2- | sed 's#https\?://##; s#/.*##' || true)"

echo
echo "  Garnish Hunt OMS installer  ($([ $UPGRADE = 1 ] && echo 'upgrade of existing install' || echo 'new install'))"
echo
DOMAIN="$(ask 'Web address for the app, e.g. billing.garnishhunt.com' "$OLDURL")"
[ -n "$DOMAIN" ] || die "A web address is needed."
DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%%/*}"
EMAIL="$(ask 'Email for the free HTTPS certificate (expiry notices)' 'hello@etechs.net')"
ADMINPASS=""
if [ ! -f "$APP/.env" ]; then
  while [ ${#ADMINPASS} -lt 8 ]; do ADMINPASS="$(asks 'Choose the admin password (8+ characters, for username: admin)')"; done
fi

say "Checking that $DOMAIN points to this server"
MYIP="$(curl -fsS4 --max-time 8 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
DNSIP="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR==1{print $1}' || true)"
DNS_OK=0
if [ -n "$DNSIP" ] && [ "$DNSIP" = "$MYIP" ]; then DNS_OK=1; echo "OK: $DOMAIN → $MYIP"
else warn "$DOMAIN points to '${DNSIP:-nothing}', this server is $MYIP. Add an A record for $DOMAIN → $MYIP in your DNS panel. The app will be installed now; run this script again later to get HTTPS."; fi

say "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl git nginx ca-certificates >/dev/null
NODE_OK=0
if command -v node >/dev/null; then node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' && NODE_OK=1 || true; fi
if [ $NODE_OK = 0 ]; then
  say "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "Node $(node -v)"
NODE="$(command -v node)"

id "$RUNUSER" >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin -d "$APP" "$RUNUSER"

if [ $UPGRADE = 1 ]; then
  say "Upgrading the app in $APP (data and .env are kept)"
  systemctl stop "$SVC" 2>/dev/null || true
  mkdir -p "$APP/data/backups"
  for f in billing.db oms.db; do [ -f "$APP/data/$f" ] && cp -a "$APP/data/$f" "$APP/data/backups/$f.before-upgrade-$(date +%F-%H%M)"; done
  git config --global --add safe.directory "$APP" || true
  git -C "$APP" fetch -q --depth 1 origin "$BRANCH"
  git -C "$APP" checkout -q -f -B "$BRANCH" FETCH_HEAD
else
  say "Downloading the app to $APP"
  git clone -q --depth 1 -b "$BRANCH" "$REPO" "$APP"
fi
mkdir -p "$APP/data"

# pick a free port (keep the old one on upgrade)
PORT="${OLDPORT:-}"
if [ -z "$PORT" ]; then
  PORT=3000
  inuse() { if command -v ss >/dev/null; then ss -ltn "( sport = :$1 )" | grep -q ":$1"; else (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; fi; }
  while inuse "$PORT"; do PORT=$((PORT+1)); done
fi

say "Writing settings (.env)"
ENVF="$APP/.env"
if [ ! -f "$ENVF" ]; then
  cat > "$ENVF" <<EOF
PORT=$PORT
HOST=127.0.0.1
PUBLIC_URL=https://$DOMAIN
COOKIE_SECURE=1
ADMIN_USER=admin
ADMIN_PASSWORD=$ADMINPASS
SHOP_NAME="Garnish Hunt"
INVOICE_PREFIX=GH
DEFAULT_DELIVERY_CHARGE=70
SF_SYNC_MINUTES=30
EOF
else
  setkv() { if grep -qE "^$1=" "$ENVF"; then sed -i "s#^$1=.*#$1=$2#" "$ENVF"; else echo "$1=$2" >> "$ENVF"; fi; }
  setkv PORT "$PORT"; setkv HOST 127.0.0.1; setkv PUBLIC_URL "https://$DOMAIN"; setkv COOKIE_SECURE 1
fi
chown -R "$RUNUSER:$RUNUSER" "$APP"; chmod 600 "$ENVF"

say "Setting up the background service"
sed "s#/usr/bin/node#$NODE#" "$APP/deploy/garnish-billing.service" > /etc/systemd/system/$SVC.service
systemctl daemon-reload
systemctl enable -q "$SVC"
systemctl restart "$SVC"

ok=0; for i in $(seq 1 20); do code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/me" || true)"; [ "$code" = 401 ] && { ok=1; break; }; sleep 0.5; done
[ $ok = 1 ] || { journalctl -u "$SVC" -n 30 --no-pager; die "The app did not start. The log is above."; }
echo "App is running on port $PORT"

if [ $UPGRADE = 1 ] && [ -f "$APP/data/billing.db" ] && [ ! -f "$APP/data/.migrated-v1" ]; then
  say "Copying orders and products from the first version"
  systemctl stop "$SVC"
  runuser -u "$RUNUSER" -- env DATA_DIR="$APP/data" "$NODE" "$APP/scripts/migrate-v1.js" "$APP/data/billing.db" && touch "$APP/data/.migrated-v1" && chown "$RUNUSER:$RUNUSER" "$APP/data/.migrated-v1"
  systemctl start "$SVC"; sleep 1
fi

say "Setting up nginx for $DOMAIN"
NG=/etc/nginx/sites-available/$SVC
sed -e "s#billing.example.com#$DOMAIN#g" -e "s#127.0.0.1:3000#127.0.0.1:$PORT#g" "$APP/deploy/nginx.conf" > "$NG.new"
if [ -f "$NG" ] && grep -q "ssl_certificate" "$NG"; then
  # keep the certificate lines certbot added before
  warn "Existing HTTPS config found for this site; leaving it and only updating the port."
  sed -i "s#127.0.0.1:[0-9]\+#127.0.0.1:$PORT#g" "$NG"; rm -f "$NG.new"
  grep -q "location /api/events" "$NG" || warn "Add the /api/events block from $APP/deploy/nginx.conf to $NG for instant live updates."
else
  mv "$NG.new" "$NG"
fi
ln -sf "$NG" /etc/nginx/sites-enabled/$SVC
nginx -t >/dev/null 2>&1 || { nginx -t; die "nginx config problem (shown above). Your other sites were not changed."; }
systemctl reload nginx

if [ $DNS_OK = 1 ]; then
  say "Getting the HTTPS certificate"
  apt-get install -y -qq certbot python3-certbot-nginx >/dev/null
  if certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect >/tmp/certbot.log 2>&1; then echo "HTTPS is on"
  else warn "Certificate failed (see /tmp/certbot.log). The app still works on http://$DOMAIN. Fix DNS or the firewall, then run this script again."; fi
fi
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow 'Nginx Full' >/dev/null || true; fi

say "Nightly backup at 3 am"
CRON="0 3 * * * cd $APP && $NODE scripts/backup.js >> data/backup.log 2>&1"
CUR="$(crontab -u "$RUNUSER" -l 2>/dev/null || true)"
{ printf '%s\n' "$CUR" | grep -v -e 'scripts/backup.js' -e '^$' || true; echo "$CRON"; } | crontab -u "$RUNUSER" -

SCHEME=http; if [ $DNS_OK = 1 ] && grep -q ssl_certificate "$NG"; then SCHEME=https; fi
cat <<EOF

  ✔ Garnish Hunt OMS is live:  $SCHEME://$DOMAIN
    Sign in: admin$( [ -n "$ADMINPASS" ] && echo " / the password you just chose" || echo " (your existing password)" )

  Next, in the app:
    1. Courier → Steadfast: paste API key + secret key, Save, Test connection
    2. Same page: Create token, then in Steadfast → Tools → Webhook paste
         Callback URL:  https://$DOMAIN/api/sf/webhook
         Auth token:    (the token shown in the app)
    3. Settings → Business settings: phone, address, delivery charges

  Logs:     journalctl -u $SVC -f
  Restart:  systemctl restart $SVC
  Update:   run this same command again
EOF
