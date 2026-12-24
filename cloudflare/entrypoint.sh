#!/usr/bin/env bash
set -euo pipefail

PGDATA=/tmp/pgdata
rm -rf "$PGDATA" /tmp/candles-restored
mkdir -p "$PGDATA" /var/run/postgresql
chown -R postgres:postgres "$PGDATA" /var/run/postgresql

su -s /bin/bash postgres -c "initdb -D '$PGDATA' --auth=trust --username=postgres --encoding=UTF8 --no-locale >/dev/null"
cat >> "$PGDATA/postgresql.conf" <<'CONF'
listen_addresses = '127.0.0.1'
port = 5432
shared_buffers = 256MB
max_connections = 50
synchronous_commit = off
checkpoint_timeout = 10min
CONF

su -s /bin/bash postgres -c "pg_ctl -D '$PGDATA' -l /tmp/postgres.log -w start"
su -s /bin/bash postgres -c "createdb -U postgres railway"

echo "[entrypoint] restoring snapshot from Cloudflare D1..."
node /sync-state.mjs restore

echo "[entrypoint] running Drizzle migrations..."
cd /app && npm run migrate --workspace @props/server

# The snapshot jobs run niced: on half a vCPU, a dump and its gzip must not slow the API.
echo "[entrypoint] starting background state sync watcher..."
nice -n 10 node /sync-state.mjs watch &
WATCH_PID=$!

echo "[entrypoint] starting Props.trade Fastify server..."
cd /app/server
node --import tsx src/main.ts &
APP_PID=$!

# Chart history comes back beside the running server, which only adds to the table: nothing waits for it.
echo "[entrypoint] restoring chart history from Cloudflare D1 in the background..."
nice -n 10 node /sync-state.mjs restore-candles &
CANDLES_PID=$!

shutdown() {
  echo "[entrypoint] received stop signal, shutting down cleanly..."
  kill -TERM "$WATCH_PID" "$CANDLES_PID" 2>/dev/null || true
  kill -TERM "$APP_PID" 2>/dev/null || true
  wait "$APP_PID" 2>/dev/null || true
  echo "[entrypoint] flushing final Postgres snapshot to Cloudflare D1..."
  node /sync-state.mjs backup --force || true
  node /sync-state.mjs backup-candles --force || true
  su -s /bin/bash postgres -c "pg_ctl -D '$PGDATA' -m fast stop" || true
  exit 0
}

trap shutdown TERM INT
# set -e would end the script at a failed wait, before the final backups.
STATUS=0
wait "$APP_PID" || STATUS=$?
kill -TERM "$WATCH_PID" "$CANDLES_PID" 2>/dev/null || true
node /sync-state.mjs backup --force || true
node /sync-state.mjs backup-candles --force || true
su -s /bin/bash postgres -c "pg_ctl -D '$PGDATA' -m fast stop" || true
exit "$STATUS"
