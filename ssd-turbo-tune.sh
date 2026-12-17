#!/bin/bash
# ====================================================================
# AIPC SSD Turbo Tune — max safe I/O speed (Linux kernel + mounts)
# Works on Oracle Cloud BlockVolumes (cannot change cloud IOPS tier here).
# Run as ubuntu with sudo on Server 1 or Server 2.
# ====================================================================
set -euo pipefail

echo "=========================================="
echo "  AIPC SSD TURBO TUNE"
echo "=========================================="

MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 2048 ]; then
  DIRTY_RATIO=15
  DIRTY_BG=5
  echo "RAM=${MEM_MB}MB → conservative write cache"
else
  DIRTY_RATIO=40
  DIRTY_BG=10
  echo "RAM=${MEM_MB}MB → aggressive write cache"
fi

# ── 1. I/O scheduler + queue depth (SSD = none / mq-deadline) ───────
tune_block_dev() {
  local dev="$1"
  local sched_path="/sys/block/${dev}/queue/scheduler"
  [ -f "$sched_path" ] || return 0

  if grep -q none "$sched_path" 2>/dev/null; then
    echo none | sudo tee "$sched_path" >/dev/null 2>&1 || true
  elif grep -q mq-deadline "$sched_path" 2>/dev/null; then
    echo mq-deadline | sudo tee "$sched_path" >/dev/null 2>&1 || true
  fi

  [ -f "/sys/block/${dev}/queue/read_ahead_kb" ] && \
    echo 256 | sudo tee "/sys/block/${dev}/queue/read_ahead_kb" >/dev/null 2>&1 || true
  [ -f "/sys/block/${dev}/queue/nr_requests" ] && \
    echo 1024 | sudo tee "/sys/block/${dev}/queue/nr_requests" >/dev/null 2>&1 || true
  [ -f "/sys/block/${dev}/queue/add_random" ] && \
    echo 0 | sudo tee "/sys/block/${dev}/queue/add_random" >/dev/null 2>&1 || true

  echo "  ✅ $dev → $(cat "$sched_path" 2>/dev/null | tr -d '\n')"
}

for dev in /sys/block/sd*; do
  [ -d "$dev" ] || continue
  tune_block_dev "$(basename "$dev")"
done

# Persistent scheduler on reboot
sudo tee /etc/udev/rules.d/60-aipc-ssd-scheduler.rules >/dev/null <<'EOF'
# AIPC: lowest-latency scheduler for cloud block volumes
ACTION=="add|change", KERNEL=="sd[a-z]", ATTR{queue/scheduler}="none"
EOF
sudo udevadm control --reload-rules 2>/dev/null || true

# ── 2. Kernel VM / write-back tuning ───────────────────────────────
sudo tee /etc/sysctl.d/99-aipc-ssd-turbo.conf >/dev/null <<EOF
# AIPC SSD turbo — faster writes, less fsync jitter
vm.swappiness = 1
vm.dirty_ratio = ${DIRTY_RATIO}
vm.dirty_background_ratio = ${DIRTY_BG}
vm.dirty_expire_centisecs = 3000
vm.dirty_writeback_centisecs = 500
vm.vfs_cache_pressure = 50
fs.file-max = 2097152
fs.aio-max-nr = 1048576
EOF
sudo sysctl -p /etc/sysctl.d/99-aipc-ssd-turbo.conf >/dev/null
echo "✅ sysctl tuned (dirty_ratio=${DIRTY_RATIO})"

# ── 3. Mount options: noatime + discard (TRIM) on SSD paths ────────
remount_turbo() {
  local mp="$1"
  mountpoint -q "$mp" 2>/dev/null || return 0
  sudo mount -o remount,noatime,nodiratime,discard "$mp" 2>/dev/null || \
    sudo mount -o remount,noatime,nodiratime "$mp" 2>/dev/null || true
  echo "  ✅ remounted $mp → $(mount | grep " $mp " | sed 's/.*type/type/')"
}

for mp in /mnt/aipc-data /mnt/aipc-backup /mnt/aipc-extra /opt/aipc-cache; do
  remount_turbo "$mp"
done
remount_turbo /

# fstab: add noatime,nodiratime,discard to block-volume mounts
if [ -f /etc/fstab ]; then
  sudo cp /etc/fstab /etc/fstab.bak.aipc-turbo
  sudo sed -i \
    -e 's|\(/mnt/aipc-[^ ]*\)[ ]*ext4[ ]*defaults,nofail|\1 ext4 defaults,nofail,noatime,nodiratime,discard|g' \
    -e 's|\(/opt/aipc-cache\)[ ]*ext4[ ]*defaults|\1 ext4 defaults,noatime,nodiratime,discard|g' \
    /etc/fstab 2>/dev/null || true
  echo "✅ fstab updated for SSD mount flags"
fi

# ── 4. Weekly TRIM (keeps cloud SSD fast long-term) ────────────────
sudo systemctl enable fstrim.timer 2>/dev/null || true
sudo systemctl start fstrim.timer 2>/dev/null || true
echo "✅ fstrim.timer enabled"

# ── 5. Quick sequential write benchmark (128MB) ────────────────────
bench_dir="/mnt/aipc-extra"
[ -d "$bench_dir" ] || bench_dir="/opt/aipc-cache"
[ -d "$bench_dir" ] || bench_dir="/tmp"
TEST="$bench_dir/.aipc-ssd-bench.tmp"
echo "Benchmark write on $bench_dir ..."
WR=$(sudo dd if=/dev/zero of="$TEST" bs=1M count=128 oflag=direct 2>&1 | tail -1)
sudo rm -f "$TEST"
echo "  $WR"

echo ""
echo "=========================================="
echo "✅ SSD TURBO TUNE COMPLETE"
echo "   Note: cloud IOPS tier is set in Oracle"
echo "   Console → Block Volume → Performance."
echo "=========================================="
