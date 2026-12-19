#!/bin/sh
# Dump the Infliq database. Requires pg_dump on PATH and the same DB_* variables as the app.
# Writes a custom-format archive under backend/backups. Does not print the password.
set -eu
cd "$(dirname "$0")/.."
mkdir -p backups
stamp="$(date +%Y%m%d%H%M%S)"
out="backups/infliq-${stamp}.dump"
export PGPASSWORD="${DB_PASSWORD:-}"
if [ -n "${DATABASE_URL:-}" ]; then
  pg_dump --format=custom --file "$out" --dbname "$DATABASE_URL"
else
  pg_dump --format=custom --file "$out" \
    --host "${DB_HOST:-127.0.0.1}" \
    --port "${DB_PORT:-5432}" \
    --username "${DB_USER:-postgres}" \
    --dbname "${DB_NAME:-infliq}"
fi
unset PGPASSWORD
echo "Wrote $out"
