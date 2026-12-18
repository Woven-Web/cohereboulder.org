#!/usr/bin/env bash
# Runs scripts/calendar-desktop-e2e.mjs (and, with a shots dir, scripts/desktop-walk.mjs)
# hermetically: a fresh local D1/KV, the regenOS mock (MOCK_NOTIFY=1: two events that just ended by
# the real clock, so after the festival a member's upcoming seats here) and `wrangler dev`.
# Nothing leaves this machine; no production or scenius.social endpoint is contacted and nothing
# is sent.
#
#   npm run build && E2E_PORT_OFFSET=1800 bash scripts/calendar-desktop-e2e.sh [shots-dir]
#
# It only ever stops processes it started (their own process groups).

set -euo pipefail
cd "$(dirname "$0")/.."
SHOTS_DIR="${1:-}"
OFFSET=${E2E_PORT_OFFSET:-0}
P_WORKER=$(( 28980 + OFFSET )); P_INSPECT=$(( 28981 + OFFSET )); P_MOCK=$(( 28982 + OFFSET ))

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/cal-desktop-e2e-XXXXXX")"
PERSIST_DIR="$SCRATCH/state"
export WRANGLER_LOG_PATH="$SCRATCH/wrangler.log"
export npm_config_logs_dir="$SCRATCH/npm-logs"
PERSIST=(--persist-to "$PERSIST_DIR")
PIDS=()
stop() { local pid; for pid in "${PIDS[@]:-}"; do [ -n "$pid" ] && kill -TERM -- "-$pid" >/dev/null 2>&1 || true; done; wait >/dev/null 2>&1 || true; }
trap 'stop; rm -rf "$SCRATCH"' EXIT
wait_for() { local tries=60; while ! curl -s -o /dev/null "$1" 2>/dev/null; do tries=$((tries - 1)); [ "$tries" -le 0 ] && { echo "::error::$2 never became ready"; exit 1; }; sleep 1; done; }

npx wrangler d1 execute cohere --local "${PERSIST[@]}" --file=worker/schema.sql >/dev/null
npx wrangler d1 execute cohere --local "${PERSIST[@]}" --file=worker/migrations/0002_register_2026_refresh.sql >/dev/null
npx wrangler d1 execute cohere --local "${PERSIST[@]}" --file=scripts/fixtures/look-companion.sql >/dev/null

# The scripts' browsers are fixed to Oct 16 noon in Boulder (NOON, which calendar-desktop-e2e.mjs checks
# matches), and so is the Worker's event listing, or after the festival it drops these October events
# as long over. The mock stays on the real clock: MOCK_NOTIFY's "just ended" events (the member is
# seated on both) end after the festival, so to this lane they are the member's upcoming RSVPs that
# Your next shows. The mock's "Last Month's Potluck" (real now − 21 days) is listed for runs from
# about Nov 6 on, on a festival day until about Nov 15; no check counts it or depends on its absence.
export E2E_LISTING_NOW=2026-10-16T18:00:00Z
MOCK_NOTIFY=1 PORT="$P_MOCK" setsid node scripts/regenos-mock.mjs >"$SCRATCH/mock.log" 2>&1 & PIDS+=("$!")
wait_for "http://127.0.0.1:$P_MOCK/xrpc/social.scenius.getEvents" "regenOS mock"
setsid node node_modules/wrangler/bin/wrangler.js dev --port "$P_WORKER" --inspector-port "$P_INSPECT" "${PERSIST[@]}" \
  --var REGENOS_LOGIN_ENABLED:true \
  --var "PUBLIC_BASE_URL:http://127.0.0.1:$P_WORKER" \
  --var REGENOS_SERVICE_TOKEN:mock-token \
  --var "REGENOS_BASE_URL:http://127.0.0.1:$P_MOCK" \
  --var "TECHNE_PDS_URL:http://127.0.0.1:$P_MOCK" \
  --var "TECHNE_PLC_URL:http://127.0.0.1:$P_MOCK/plc" \
  --var REGENOS_COLLECTIVE_DID:did:plc:mockscene \
  --var "E2E_LISTING_NOW:$E2E_LISTING_NOW" \
  >"$SCRATCH/worker.log" 2>&1 & PIDS+=("$!")
wait_for "http://127.0.0.1:$P_WORKER/" "wrangler dev"

BASE="http://127.0.0.1:$P_WORKER"; MOCK="http://127.0.0.1:$P_MOCK"
status=0
# The walk first: it wants a member who has not yet shared a harvest, which the e2e then does.
if [ -n "$SHOTS_DIR" ] && [ "${WALK:-1}" = "1" ]; then
  node scripts/desktop-walk.mjs "$BASE" "$MOCK" "$SHOTS_DIR" || status=1
fi
if [ -n "$SHOTS_DIR" ] && [ "${WALKMOCK:-0}" = "1" ]; then
  node scripts/walk-mock.mjs "$BASE" "$MOCK" "$SHOTS_DIR" || status=1
fi
[ "${E2E:-1}" = "0" ] || node scripts/calendar-desktop-e2e.mjs "$BASE" "$MOCK" ${SHOTS_DIR:+"$SHOTS_DIR/e2e"} || status=1
[ "$status" -eq 0 ] || { echo "--- worker log (tail) ---"; tail -60 "$SCRATCH/worker.log"; }
exit "$status"
