#!/usr/bin/env bash
# Runs every CRM browser suite against a local copy of crm/ with all Supabase calls mocked (no real data is touched).
# Needs Node 18+ and Playwright with Chromium (NODE_PATH must reach the playwright package).
# Usage: elite-plus/_backend/crm-tests/run-all.sh [suite-number…]   e.g. run-all.sh 05 07
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../../.." && pwd)"
PORT="${CRM_PORT:-8099}"; export CRM_BASE="http://localhost:$PORT/"
mkdir -p "$HERE/out"
python3 -m http.server "$PORT" --directory "$ROOT/crm" >/dev/null 2>&1 & SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT
sleep 1
fail=0
for f in "$HERE"/0*.mjs; do
  n="$(basename "$f" .mjs)"
  if [ $# -gt 0 ] && ! printf '%s\n' "$@" | grep -qx "${n%%-*}"; then continue; fi
  node "$f" > "$HERE/out/$n.log" 2>&1
  p=$(grep -c '^PASS' "$HERE/out/$n.log"); x=$(grep -c '^FAIL\|pageerror\|Error:' "$HERE/out/$n.log")
  printf '%-34s %3s pass  %s\n' "$n" "$p" "$([ "$x" = 0 ] && echo ok || echo "FAILED ($x) — see out/$n.log")"
  [ "$x" = 0 ] || fail=1
done
exit $fail
