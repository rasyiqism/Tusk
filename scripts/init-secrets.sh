#!/usr/bin/env bash
set -euo pipefail

# Generates strong secrets and a ready-to-use .env for local or Dokploy deployments.
# Usage: ./scripts/init-secrets.sh [admin_password]

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FORCE=false
ADMIN_PASS=""

for arg in "$@"; do
  if [[ "$arg" == "--force" ]]; then
    FORCE=true
  elif [[ -z "$ADMIN_PASS" ]]; then
    ADMIN_PASS="$arg"
  fi
done

if [[ -f "$ROOT_DIR/.env" && "$FORCE" != "true" ]]; then
  read -rp ".env already exists. Overwrite it? This will rotate MASTER_KEY and DB passwords! [y/N]: " CONFIRM
  if [[ ! "$CONFIRM" =~ ^[Yy]$ ]]; then
    echo "[init-secrets] Aborted; existing .env left untouched."
    exit 0
  fi
fi

if [[ -z "$ADMIN_PASS" ]]; then
  read -rsp "Enter new Panel Admin password: " ADMIN_PASS
  echo
fi

if [[ -z "$ADMIN_PASS" ]]; then
  echo "Error: admin password cannot be empty." >&2
  exit 1
fi

PG_PASS="$(openssl rand -hex 20)"
PGB_PASS="$(openssl rand -hex 20)"
MASTER_KEY="$(openssl rand -hex 32)"
BACKUP_KEY="$(openssl rand -hex 32)"

if command -v bun >/dev/null 2>&1; then
  ADMIN_HASH="$(bun -e "console.log(await Bun.password.hash(process.argv[1], { algorithm: 'argon2id' }))" "$ADMIN_PASS")"
  ADMIN_HASH_B64="$(bun -e "console.log(Buffer.from(process.argv[1]).toString('base64'))" "$ADMIN_HASH")"
else
  echo "Error: bun is required to generate Argon2id password hash." >&2
  exit 1
fi

cat > "$ROOT_DIR/.env" <<EOF
PG_SUPERUSER_PASSWORD=$PG_PASS
PGBOUNCER_AUTH_PASSWORD=$PGB_PASS
PANEL_ADMIN_PASSWORD_HASH_B64=$ADMIN_HASH_B64
MASTER_KEY=$MASTER_KEY
BACKUP_ENCRYPTION_KEY=$BACKUP_KEY
PUBLIC_DB_HOST=localhost
EOF

chmod 600 "$ROOT_DIR/.env"
echo "[init-secrets] Generated minimal 6-line .env (configure S3, SMTP, and alerts in Panel -> Settings)"
