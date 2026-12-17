#!/bin/bash
set -u
BASE="${1:-http://127.0.0.1:5000}"
HDR=(-H 'x-app-version: 5.0.30')
PASS=0; FAIL=0; WARN=0

check() {
  local name="$1" expect="$2" code="$3"
  if echo "$code" | grep -qE "$expect"; then
    echo "  OK  $name -> HTTP $code"
    PASS=$((PASS+1))
  else
    echo "  FAIL $name -> HTTP $code (expected $expect)"
    FAIL=$((FAIL+1))
  fi
}

echo "=== BACKEND SMOKE: $BASE ==="
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health"); check health '200' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/system/bootstrap" "${HDR[@]}"); check bootstrap '200' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/study-journey/config" "${HDR[@]}"); check study-config '200' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/banks/quarantine" "${HDR[@]}"); check quarantine '401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -X PATCH "$BASE/api/v1/banks/000000000000000000000001/restore" "${HDR[@]}"); check restore '401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/onboarding/diagnostic/status" "${HDR[@]}"); check onboarding '401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/feed" "${HDR[@]}"); check feed '200|401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/wallet/status" "${HDR[@]}"); check wallet '401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/wallet/deduct-pk-fee" -H 'Content-Type: application/json' -d '{}' "${HDR[@]}"); check deduct-pk '401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/v1/wallet/join-pk-room" -H 'Content-Type: application/json' -d '{}' "${HDR[@]}"); check join-pk '401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/app-guide/economy" "${HDR[@]}"); check app-guide-economy '401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/guide/ask" -X POST -H 'Content-Type: application/json' -d '{}' "${HDR[@]}"); check guide-ask '401' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/tutor/explain" -X POST -H 'Content-Type: application/json' -d '{}' "${HDR[@]}"); check tutor '401' "$code"

echo "RESULT: $PASS ok, $FAIL fail"
exit $FAIL
