#!/bin/bash
# ====================================================================
# AIPC CPU Turbo Tune — max performance on cloud VPS (both servers)
# Oracle/ cloud VMs hide cpufreq — we tune kernel scheduler + process
# priority so Node/nginx always get CPU first.
# ====================================================================
set -euo pipefail

echo "=========================================="
echo "  AIPC CPU TURBO TUNE"
echo "=========================================="

CORES=$(nproc)
echo "CPU cores: $CORES"
lscpu 2>/dev/null | grep -E 'Model name|CPU MHz|CPU max|CPU min' || true

# ── 1. Performance governor (if hypervisor exposes cpufreq) ─────────
GOV_SET=0
for gov in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do
  [ -f "$gov" ] || continue
  if grep -q performance "${gov%/*}/scaling_available_governors" 2>/dev/null; then
    echo performance | sudo tee "$gov" >/dev/null 2>&1 && GOV_SET=1
  fi
done
if [ "$GOV_SET" = 1 ]; then
  echo "✅ cpufreq governor → performance"
else
  echo "ℹ️  No cpufreq interface (normal on Oracle Cloud VM — hypervisor sets ~2GHz)"
fi

# Disable CPU idle deep states when accessible (VM may ignore)
for state in /sys/devices/system/cpu/cpu*/cpuidle/state*/disable; do
  [ -f "$state" ] && echo 1 | sudo tee "$state" >/dev/null 2>&1 || true
done

# ── 2. Kernel scheduler — favour server workloads ─────────────────
sudo tee /etc/sysctl.d/99-aipc-cpu-turbo.conf >/dev/null <<'EOF'
# AIPC CPU turbo — applied keys only (see cpu-turbo-tune.sh)
EOF

apply_sysctl() {
  local key="$1" val="$2"
  local proc="/proc/sys/${key//./\/}"
  [ -f "$proc" ] || return 0
  echo "$key = $val" | sudo tee -a /etc/sysctl.d/99-aipc-cpu-turbo.conf >/dev/null
  sudo sysctl -w "$key=$val" >/dev/null 2>&1 || true
}

apply_sysctl kernel.sched_autogroup_enabled 0
apply_sysctl kernel.sched_min_granularity_ns 10000000
apply_sysctl kernel.sched_wakeup_granularity_ns 15000000
apply_sysctl kernel.numa_balancing 0
apply_sysctl net.core.busy_poll 50
apply_sysctl net.core.busy_read 1
echo "✅ scheduler sysctl tuned"

# ── 3. PM2 / Node / nginx process priority (renice) ───────────────
sudo tee /usr/local/bin/aipc-cpu-priority.sh >/dev/null <<'SCRIPT'
#!/bin/bash
# Re-apply high CPU priority for AIPC processes (safe renice only)
renice_proc() {
  local nice="$1"
  shift
  for name in "$@"; do
    pids=$(pgrep -f "$name" 2>/dev/null || true)
    for pid in $pids; do
      sudo renice -n "$nice" -p "$pid" >/dev/null 2>&1 || true
    done
  done
}

# Node backends — highest user priority
renice_proc -10 "node.*aipc-backend/server.js"
renice_proc -10 "node.*aipc-live-server/server.js"
renice_proc -8  "PM2 v"

# nginx workers — above default
for pid in $(pgrep -x nginx 2>/dev/null); do
  sudo renice -n -5 -p "$pid" >/dev/null 2>&1 || true
done

# redis — fast cache responses
for pid in $(pgrep -x redis-server 2>/dev/null); do
  sudo renice -n -3 -p "$pid" >/dev/null 2>&1 || true
done
SCRIPT
sudo chmod +x /usr/local/bin/aipc-cpu-priority.sh

sudo tee /etc/systemd/system/aipc-cpu-priority.service >/dev/null <<EOF
[Unit]
Description=AIPC CPU priority boost for Node/nginx
After=pm2-ubuntu.service nginx.service redis-server.service
Wants=pm2-ubuntu.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/aipc-cpu-priority.sh
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable aipc-cpu-priority.service >/dev/null 2>&1 || true
sudo systemctl start aipc-cpu-priority.service 2>/dev/null || sudo bash /usr/local/bin/aipc-cpu-priority.sh

sudo tee /etc/systemd/system/aipc-cpu-priority.timer >/dev/null <<EOF
[Unit]
Description=Re-apply AIPC CPU priority every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable aipc-cpu-priority.timer >/dev/null 2>&1 || true
sudo systemctl start aipc-cpu-priority.timer 2>/dev/null || true
echo "✅ PM2/nginx/redis priority boosted (systemd timer every 5 min)"

# ── 6. Show current process nice values ───────────────────────────
echo ""
echo "Process priorities:"
ps -eo pid,ni,comm,args --sort=-ni | grep -E 'nginx|node|redis|PM2' | grep -v grep | head -12 || true

echo ""
echo "=========================================="
echo "✅ CPU TURBO TUNE COMPLETE"
echo "   Cloud VM CPU freq is fixed by Oracle."
echo "   For MORE cores: upgrade instance shape"
echo "   (Console → Compute → Change shape)."
echo "=========================================="
