#!/bin/sh
# Starts the API and the web app side by side. If either exits, the container
# stops (so `restart: unless-stopped` brings both back).
set -e

# Optional: apply pending Prisma migrations before starting (RUN_MIGRATIONS=true).
if [ "$RUN_MIGRATIONS" = "true" ]; then
  echo "[entrypoint] running prisma migrate deploy"
  (cd /app/packages/db && pnpm exec prisma migrate deploy)
fi

(cd /app/apps/api && exec pnpm start) &
API_PID=$!

# API listens on $API_PORT (read by apps/api/src/env.ts); web on $WEB_PORT.
(cd /app/apps/web && exec pnpm exec next start -p "${WEB_PORT:-3000}") &
WEB_PID=$!

trap 'kill -TERM $API_PID $WEB_PID 2>/dev/null' TERM INT

# Wait until one of them exits, then take the other down too.
while kill -0 $API_PID 2>/dev/null && kill -0 $WEB_PID 2>/dev/null; do
  sleep 2
done
echo "[entrypoint] a process exited — shutting down"
kill -TERM $API_PID $WEB_PID 2>/dev/null || true
wait
exit 1
