#!/bin/bash
# Configure feed R2 S3 API keys on backend server and upload camera manifest.
# Usage:
#   FEED_R2_ACCESS_KEY_ID=... FEED_R2_SECRET_ACCESS_KEY=... ./scripts/setup-feed-r2-login.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/.env"
ACCESS="${FEED_R2_ACCESS_KEY_ID:-}"
SECRET="${FEED_R2_SECRET_ACCESS_KEY:-}"

if [[ -z "$ACCESS" || -z "$SECRET" ]]; then
  echo "Set FEED_R2_ACCESS_KEY_ID and FEED_R2_SECRET_ACCESS_KEY (feed Cloudflare account R2 API token)."
  exit 1
fi

upsert_env() {
  local key="$1"
  local val="$2"
  if grep -q "^${key}=" "$ENV_FILE" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=\"${val}\"|" "$ENV_FILE"
  else
    printf '\n%s="%s"\n' "$key" "$val" >> "$ENV_FILE"
  fi
}

upsert_env FEED_R2_ACCESS_KEY_ID "$ACCESS"
upsert_env FEED_R2_SECRET_ACCESS_KEY "$SECRET"

cd "$ROOT"

echo "=== Feed R2 login test ==="
node "$ROOT/scripts/test-feed-r2-login.mjs"

echo ""
echo "=== Upload camera/manifest.json ==="
MANIFEST="${1:-/tmp/camera-manifest.json}"
if [[ ! -f "$MANIFEST" ]]; then
  echo "Manifest not found: $MANIFEST"
  exit 1
fi
node "$ROOT/scripts/upload-camera-manifest-r2.mjs" "$MANIFEST"

echo ""
echo "=== Restart backend ==="
pm2 restart aipc-backend --update-env || true
echo "Done."
