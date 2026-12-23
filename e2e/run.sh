#!/usr/bin/env bash
# Run the queuepilot-web E2E suites against a LOCAL server + temp data copies.
# Needs: gatehouse-request (Plex goes through e2e/gatehouse-plex.ts; no token is read here),
# mux-magic's node_modules (playwright),
# and PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers (agent-sandbox-base).
# live-smoke.ts is separate: it drives https://plex-channels.example.com read-only.
set -euo pipefail
cd "$(dirname "$0")/.."
# The frontend is a Vite build since M6d — the server serves web/dist, so a stale (or
# missing) dist means every browser suite drives an empty page.
[ -d web/node_modules ] || pnpm install --frozen-lockfile
pnpm --filter queuepilot-web run build
# server/src is TypeScript: `node` can neither load an entry point ending .ts nor resolve the
# `./foo.js` specifiers inside it, so every harness AND the server itself run through tsx.
# tsx is a server/ devDependency, hence the explicit bin path (npx is denied fleet-wide).
[ -d server/node_modules ] || pnpm install --frozen-lockfile
TSX=server/node_modules/.bin/tsx
# Plex goes through the Gatehouse forwarder. The broker adds the real token; this is a placeholder.
export GATEHOUSE_PLEX_PORT="${GATEHOUSE_PLEX_PORT:-18799}"
"$TSX" e2e/gatehouse-plex.ts &
PLEXGW=$!
trap 'kill $PLEXGW 2>/dev/null || true' EXIT
export PLEX_API_SERVER_URL="http://127.0.0.1:$GATEHOUSE_PLEX_PORT" PLEX_TOKEN=gatehouse-adds-the-token
unset MQTT_HOST MQTT_PORT MQTT_USER MQTT_PASS   # suites assert the degraded no-broker paths
export QUEUES_PATH=/tmp/queues-ui.yaml SETS_PATH=/tmp/sets-ui.yaml WEB_PORT=18768 \
       CACHE_PATH=/tmp/cache-e2e.sqlite \
       NODE_TLS_REJECT_UNAUTHORIZED=0 PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-/opt/pw-browsers}
rm -f /tmp/cache-e2e.sqlite /tmp/cache-e2e.sqlite-wal /tmp/cache-e2e.sqlite-shm
TOTAL=0
echo "=== gatehouse-plex-test ==="   # browserless; the Plex forwarder passes no token on
"$TSX" e2e/gatehouse-plex-test.ts || TOTAL=$((TOTAL+1))
echo "=== history-persist-test ==="   # manages its own server (port 18770) + files
"$TSX" e2e/history-persist-test.ts || TOTAL=$((TOTAL+1))
echo "=== api-v2-test ==="   # browserless; manages its own server + temp files (v2 endpoints)
"$TSX" e2e/api-v2-test.ts || TOTAL=$((TOTAL+1))
echo "=== sse-resync-test ==="   # browserless; SSE now-playing replay on (re)connect (+ retained snapshot via fake broker)
"$TSX" e2e/sse-resync-test.ts || TOTAL=$((TOTAL+1))
echo "=== yaml-roundtrip-test ==="   # browserless; comments survive every queues/sets mutation (Phase E)
"$TSX" e2e/yaml-roundtrip-test.ts || TOTAL=$((TOTAL+1))
echo "=== entry-objects-test ==="   # browserless; the entry OBJECT format + the migration (2026-08-21)
"$TSX" e2e/entry-objects-test.ts || TOTAL=$((TOTAL+1))
echo "=== profile-gate-test (node, D1) ==="   # browserless; PMS-log profile detection port
"$TSX" e2e/profile-gate-test.ts || TOTAL=$((TOTAL+1))
echo "=== host-config-test ==="   # browserless; env > /config/config.yaml > placeholder
"$TSX" e2e/host-config-test.ts || TOTAL=$((TOTAL+1))
echo "=== batch-stops-at-test (node) ==="   # the same table in the Node port
"$TSX" e2e/batch-stops-at-test.ts || TOTAL=$((TOTAL+1))
echo "=== rotation-length-test ==="   # browserless; a set's `length:` sizes its lineup (set > env)
"$TSX" e2e/rotation-length-test.ts || TOTAL=$((TOTAL+1))
echo "=== on-complete-test ==="   # browserless; a finished show restarts at ep1 or drops
"$TSX" e2e/on-complete-test.ts || TOTAL=$((TOTAL+1))
echo "=== filtered-queue-test ==="   # browserless; a filtered queue is a VIEW of another queue
"$TSX" e2e/filtered-queue-test.ts || TOTAL=$((TOTAL+1))
echo "=== topup-test ==="   # browserless; when a refill tick tops up, and what it appends
"$TSX" e2e/topup-test.ts || TOTAL=$((TOTAL+1))
echo "=== lineup-knobs-test ==="   # browserless; the WRITE side — create/patch store all three sparsely
"$TSX" e2e/lineup-knobs-test.ts || TOTAL=$((TOTAL+1))
echo "=== pool-editor-keeps-blocked-test ==="   # browser, no Plex; ⚙ Configure must not blank Blocked
"$TSX" e2e/pool-editor-keeps-blocked-test.ts || TOTAL=$((TOTAL+1))
echo "=== verify-member-optimistic ==="   # browser, stub Plex; a member add/remove sticks while its save is held
"$TSX" e2e/verify-member-optimistic.ts || TOTAL=$((TOTAL+1))
echo "=== playback-length-test ==="   # browserless; how long each KIND of set plays, and the derived top-up
"$TSX" e2e/playback-length-test.ts || TOTAL=$((TOTAL+1))
echo "=== collection-batch-cap-test ==="   # browserless; a Collection is ONE member = ONE batch
"$TSX" e2e/collection-batch-cap-test.ts || TOTAL=$((TOTAL+1))
echo "=== play-reorder-test ==="   # browser, no Plex; dragging a landing row sticks
"$TSX" e2e/play-reorder-test.ts || TOTAL=$((TOTAL+1))
echo "=== pending-test ==="   # browserless; what nothing plays, and only that
"$TSX" e2e/pending-test.ts || TOTAL=$((TOTAL+1))
echo "=== collection-covers-its-shows-test ==="   # browserless; a collection member covers its shows
"$TSX" e2e/collection-covers-its-shows-test.ts || TOTAL=$((TOTAL+1))
echo "=== resume-on-advance-test ==="   # browserless; every queued episode resumes, not just the head
"$TSX" e2e/resume-on-advance-test.ts || TOTAL=$((TOTAL+1))
echo "=== headers-test ==="   # browserless; asserts compression + cache headers (Phase A)
"$TSX" e2e/headers-test.ts || TOTAL=$((TOTAL+1))
echo "=== perf-queues ==="   # browserless; stub Plex + broker, asserts the cache/ETag (Phase B)
"$TSX" e2e/perf-queues.ts || TOTAL=$((TOTAL+1))
for t in queues-page-test rules-page-test shelf-tile-drag-test kbd-undo-test sse-test; do
  echo "=== $t ==="   # browser, stub Plex; each starts its own server, on its own port
  env -u WEB_PORT "$TSX" "e2e/$t.ts" || TOTAL=$((TOTAL+1))
done
for t in narrow-scroll-test drag-stability-test; do
  echo "=== $t ==="
  # Fresh server + files PER SUITE — stale lock dirs / shared servers made runs flaky.
  rm -rf /tmp/sets-ui.yaml /tmp/sets-ui.yaml.lock /tmp/queues-ui.yaml.lock /tmp/.history.json
  cp e2e/fixtures/queues.fixture.yaml /tmp/queues-ui.yaml
  "$TSX" server/src/index.ts >/tmp/web-e2e.log 2>&1 &
  SRV=$!; sleep 1.5
  "$TSX" "e2e/$t.ts" || TOTAL=$((TOTAL+1))
  # `|| true` matters under `set -e`: if this suite's server died on its own (a crash, or an
  # EADDRINUSE from a previous run's leftover) then `kill` reports "no such process" and the
  # bare form aborts the WHOLE script — the remaining suites silently never run and the
  # summary line never prints, which reads like a hang rather than one failed suite.
  kill $SRV 2>/dev/null || true; wait $SRV 2>/dev/null || true
done
echo "suites failed: $TOTAL"; exit $TOTAL
