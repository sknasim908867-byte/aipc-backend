#!/bin/bash
# ====================================================================
# AIPC — Use free SSD volumes for nginx cache, Redis, logs, uploads
# Run once on Server 1 (144.24.105.231) as ubuntu (uses sudo)
# ====================================================================
set -euo pipefail

BACKEND="/home/ubuntu/aipc-backend"
NGINX_SNIPPET="/etc/nginx/snippets/aipc-cache-locations.conf"

echo "=========================================="
echo "  AIPC SSD SPEED SETUP"
echo "=========================================="

# ── 1. Remove stale 1GB benchmark images ───────────────────────────
for MOUNT in /mnt/aipc-data /mnt/aipc-backup; do
  if [ -f "$MOUNT/test1.img" ]; then
    echo "Removing stale $MOUNT/test1.img ..."
    sudo rm -f "$MOUNT/test1.img"
  fi
done

# ── 2. SSD directories ─────────────────────────────────────────────
sudo mkdir -p \
  /mnt/aipc-extra/nginx-cache \
  /mnt/aipc-extra/nginx-temp \
  /mnt/aipc-extra/redis \
  /mnt/aipc-data/nginx-cache \
  /mnt/aipc-data/uploads \
  /mnt/aipc-backup/nginx-cache-warm \
  /mnt/aipc-backup/pm2-logs \
  /mnt/aipc-backup/nginx-logs

sudo chown -R www-data:www-data \
  /mnt/aipc-extra/nginx-cache /mnt/aipc-extra/nginx-temp \
  /mnt/aipc-data/nginx-cache /mnt/aipc-backup/nginx-cache-warm
sudo chown -R redis:redis /mnt/aipc-extra/redis 2>/dev/null || sudo chown -R redis:redis /mnt/aipc-extra/redis
sudo chown ubuntu:ubuntu /mnt/aipc-data/uploads /mnt/aipc-backup/pm2-logs

# ── 3. Redis data dir → SSD (local Redis only) ─────────────────────
if command -v redis-cli >/dev/null 2>&1 && redis-cli ping 2>/dev/null | grep -q PONG; then
  CURRENT_DIR=$(redis-cli CONFIG GET dir 2>/dev/null | tail -1 || echo "")
  if [ "$CURRENT_DIR" != "/mnt/aipc-extra/redis" ]; then
    echo "Moving Redis data to SSD ..."
    sudo systemctl stop redis-server || true
    if [ -d /var/lib/redis ] && [ "$(ls -A /var/lib/redis 2>/dev/null)" ]; then
      sudo rsync -a /var/lib/redis/ /mnt/aipc-extra/redis/
    fi
    if [ -f /etc/redis/redis.conf ]; then
      sudo sed -i 's|^dir .*|dir /mnt/aipc-extra/redis|' /etc/redis/redis.conf
      sudo sed -i 's|^dir ".*"|dir /mnt/aipc-extra/redis|' /etc/redis/redis.conf
    fi
    sudo systemctl start redis-server
    redis-cli ping
    echo "✅ Redis on /mnt/aipc-extra/redis"
  else
    echo "✅ Redis already on SSD"
  fi
fi

# ── 4. Backend uploads → SSD (symlink) ─────────────────────────────
if [ -d "$BACKEND" ]; then
  if [ ! -L "$BACKEND/uploads" ]; then
    if [ -d "$BACKEND/uploads" ] && [ "$(ls -A "$BACKEND/uploads" 2>/dev/null)" ]; then
      rsync -a "$BACKEND/uploads/" /mnt/aipc-data/uploads/
    fi
    rm -rf "$BACKEND/uploads"
    ln -s /mnt/aipc-data/uploads "$BACKEND/uploads"
    echo "✅ uploads → /mnt/aipc-data/uploads"
  fi
fi

# ── 5. PM2 logs → SSD (symlink) ────────────────────────────────────
PM2_LOGS="$HOME/.pm2/logs"
if [ -d "$PM2_LOGS" ] && [ ! -L "$PM2_LOGS" ]; then
  rsync -a "$PM2_LOGS/" /mnt/aipc-backup/pm2-logs/ 2>/dev/null || true
  rm -rf "$PM2_LOGS"
  ln -s /mnt/aipc-backup/pm2-logs "$PM2_LOGS"
  echo "✅ PM2 logs → /mnt/aipc-backup/pm2-logs"
fi

# ── 6. Nginx configs from backend repo ─────────────────────────────
if [ -f "$BACKEND/nginx.conf" ]; then
  sudo cp "$BACKEND/nginx.conf" /etc/nginx/nginx.conf
  echo "✅ nginx.conf updated"
fi

if [ -f "$BACKEND/nginx-site.conf" ]; then
  sudo cp "$BACKEND/nginx-site.conf" /etc/nginx/sites-available/api.aipcportal.in
  echo "✅ api.aipcportal.in site config updated"
fi

if [ -f "$BACKEND/nginx-cache-locations.conf" ]; then
  sudo mkdir -p /etc/nginx/snippets
  sudo cp "$BACKEND/nginx-cache-locations.conf" "$NGINX_SNIPPET"
  echo "✅ cache snippet installed"
fi

if [ -f "$BACKEND/nginx-cache-proxy-common.conf" ]; then
  sudo cp "$BACKEND/nginx-cache-proxy-common.conf" /etc/nginx/snippets/aipc-cache-proxy-common.conf
  echo "✅ cache fallback snippet installed"
fi

# Optional: nginx access/error logs on SSD (keeps root disk free)
if [ ! -L /var/log/nginx/access.log ]; then
  sudo touch /mnt/aipc-backup/nginx-logs/access.log /mnt/aipc-backup/nginx-logs/error.log
  sudo chown www-data:adm /mnt/aipc-backup/nginx-logs/*.log
  if [ -f /var/log/nginx/access.log.bak ]; then
    sudo tail -1000 /var/log/nginx/access.log.bak 2>/dev/null | sudo tee -a /mnt/aipc-backup/nginx-logs/access.log >/dev/null || true
  fi
  sudo mv /var/log/nginx/access.log /var/log/nginx/access.log.bak 2>/dev/null || true
  sudo mv /var/log/nginx/error.log /var/log/nginx/error.log.bak 2>/dev/null || true
  sudo ln -sf /mnt/aipc-backup/nginx-logs/access.log /var/log/nginx/access.log
  sudo ln -sf /mnt/aipc-backup/nginx-logs/error.log /var/log/nginx/error.log
  echo "✅ nginx logs → SSD"
fi

# ── 7. Validate & reload nginx ─────────────────────────────────────
sudo nginx -t
sudo systemctl reload nginx
echo "✅ nginx reloaded"

# ── 8. OS-level SSD turbo (scheduler, sysctl, TRIM) ────────────────
if [ -f "$BACKEND/ssd-turbo-tune.sh" ]; then
  bash "$BACKEND/ssd-turbo-tune.sh"
elif [ -f "/home/ubuntu/aipc-backend/ssd-turbo-tune.sh" ]; then
  bash "/home/ubuntu/aipc-backend/ssd-turbo-tune.sh"
fi

# ── 9. CPU turbo (scheduler + process priority) ────────────────────
if [ -f "$BACKEND/cpu-turbo-tune.sh" ]; then
  bash "$BACKEND/cpu-turbo-tune.sh"
fi

echo ""
df -h /mnt/aipc-data /mnt/aipc-backup /mnt/aipc-extra
echo ""
echo "=========================================="
echo "✅ SSD SPEED SETUP COMPLETE"
echo "   nginx cache total: 95GB (32+32+31 on 3 SSDs)"
echo "   redis:       /mnt/aipc-extra/redis"
echo "   uploads:     /mnt/aipc-data/uploads"
echo "   pm2 logs:    /mnt/aipc-backup/pm2-logs"
echo "=========================================="
