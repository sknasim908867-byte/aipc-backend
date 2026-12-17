#!/bin/bash
# Deploy maximized nginx SSD cache — run on each server after copying repo files
set -euo pipefail

HOST=$(hostname)
echo "=== AIPC nginx SSD cache deploy on $HOST ==="

if mountpoint -q /mnt/aipc-data 2>/dev/null && mountpoint -q /mnt/aipc-backup 2>/dev/null; then
  echo "Server 1 mode — 3x SSD volumes"
  BACKEND="/home/ubuntu/aipc-backend"
  sudo mkdir -p \
    /mnt/aipc-data/nginx-cache \
    /mnt/aipc-backup/nginx-cache-warm \
    /mnt/aipc-extra/nginx-cache \
    /mnt/aipc-extra/nginx-temp
  sudo chown -R www-data:www-data \
    /mnt/aipc-data/nginx-cache \
    /mnt/aipc-backup/nginx-cache-warm \
    /mnt/aipc-extra/nginx-cache \
    /mnt/aipc-extra/nginx-temp
  if [ -f "$BACKEND/nginx.conf" ]; then
    sudo cp "$BACKEND/nginx.conf" /etc/nginx/nginx.conf
  fi
  if [ -f "$BACKEND/nginx-cache-locations.conf" ]; then
    sudo cp "$BACKEND/nginx-cache-locations.conf" /etc/nginx/snippets/aipc-cache-locations.conf
  fi
  if [ -f "$BACKEND/nginx-cache-proxy-common.conf" ]; then
    sudo cp "$BACKEND/nginx-cache-proxy-common.conf" /etc/nginx/snippets/aipc-cache-proxy-common.conf
  fi
else
  echo "Server 2 mode — /opt/aipc-cache on root disk"
  LIVE="/home/ubuntu/aipc-live-server"
  CACHE="/opt/aipc-cache"
  sudo mkdir -p "$CACHE/nginx-live" "$CACHE/nginx-api" "$CACHE/nginx-temp"
  sudo chown -R www-data:www-data "$CACHE/nginx-live" "$CACHE/nginx-api" "$CACHE/nginx-temp"
  if [ -f "$LIVE/nginx-live-ssd-http.conf" ]; then
    sudo cp "$LIVE/nginx-live-ssd-http.conf" /etc/nginx/conf.d/aipc-live-ssd-cache.conf
  fi
  if [ -f "$LIVE/nginx-live-cache-locations.conf" ]; then
    sudo cp "$LIVE/nginx-live-cache-locations.conf" /etc/nginx/snippets/aipc-live-cache-locations.conf
  fi
  if [ -f "$LIVE/nginx-live-cache-proxy-common.conf" ]; then
    sudo cp "$LIVE/nginx-live-cache-proxy-common.conf" /etc/nginx/snippets/aipc-live-cache-proxy-common.conf
  fi
  # Remove broken /mnt/aipc-extra cache paths from main nginx.conf (no SSD mount on S2)
  if grep -q '/mnt/aipc-extra/nginx-cache' /etc/nginx/nginx.conf 2>/dev/null; then
    sudo python3 - <<'PY'
from pathlib import Path
p = Path("/etc/nginx/nginx.conf")
text = p.read_text()
start = text.find("    proxy_cache_path /mnt/aipc-extra/nginx-cache")
if start != -1:
    end = text.find("    proxy_temp_path /mnt/aipc-extra/nginx-temp;", start)
    if end != -1:
        end = text.find("\n", end) + 1
        text = text[:start] + "    # SSD cache: /etc/nginx/conf.d/aipc-live-ssd-cache.conf\n\n" + text[end:]
        p.write_text(text)
        print("Patched nginx.conf — removed /mnt/aipc-extra cache paths")
PY
  fi
  # Drop duplicate proxy_temp_path from conf.d if main nginx still has one
  if grep -q 'proxy_temp_path /mnt/aipc-extra' /etc/nginx/nginx.conf 2>/dev/null; then
    sudo sed -i '/^proxy_temp_path/d' /etc/nginx/conf.d/aipc-live-ssd-cache.conf 2>/dev/null || true
  fi
  # Remove duplicate aipc_disk zone from conf.d (main nginx.conf owns API cache zones on S2)
  if grep -q 'keys_zone=aipc_disk:' /etc/nginx/conf.d/aipc-live-ssd-cache.conf 2>/dev/null; then
    sudo python3 - <<'PY'
from pathlib import Path
p = Path("/etc/nginx/conf.d/aipc-live-ssd-cache.conf")
text = p.read_text()
start = text.find("proxy_cache_path /opt/aipc-cache/nginx-api")
if start != -1:
    end = text.find("\n\n", start)
    if end == -1:
        end = len(text)
    else:
        end += 2
    text = text[:start] + text[end:]
    p.write_text(text)
    print("Removed duplicate aipc_disk proxy_cache_path from conf.d")
PY
  fi
fi

sudo nginx -t
if ! sudo systemctl reload nginx 2>/dev/null; then
  sudo nginx -s reload 2>/dev/null || sudo kill -HUP "$(cat /var/run/nginx.pid 2>/dev/null)" 2>/dev/null || true
fi
echo "✅ nginx reloaded"

echo "--- Cache dirs ---"
du -sh /mnt/aipc-data/nginx-cache /mnt/aipc-backup/nginx-cache-warm /mnt/aipc-extra/nginx-cache 2>/dev/null || true
du -sh /opt/aipc-cache/nginx-live /opt/aipc-cache/nginx-api 2>/dev/null || true
df -h /mnt/aipc-data /mnt/aipc-backup /mnt/aipc-extra / 2>/dev/null | head -6
