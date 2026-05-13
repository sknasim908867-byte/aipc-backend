#!/bin/bash
# ======================================================
#  AIPC SSD Benchmark Script
# Author: Nasim Bhay
# Version: 2025.10 (Stable)
# ======================================================

echo "  Running AIPC SSD Benchmark..."
echo "======================================================"

DRIVES=("/" "/mnt/aipc-data" "/mnt/aipc-backup" "/mnt/aipc-extra")

for DRIVE in "${DRIVES[@]}"; do
  echo " Testing drive: $DRIVE"
  TEST_FILE="$DRIVE/test_speed.img"
  START=$(date +%s)
  
  # Run 1GB sequential write test
  sudo dd if=/dev/zero of=$TEST_FILE bs=16M count=64 oflag=direct status=progress 2>&1 | grep -Eo "[0-9.]+ MB/s" | tail -1
  
  END=$(date +%s)
  DURATION=$((END - START))
  echo "  Completed in ${DURATION}s"
  
  # Clean up test file
  sudo rm -f $TEST_FILE
  echo " Cleaned up test file"
  echo "------------------------------------------------------"
done

echo " Benchmark Completed Successfully!"
echo "======================================================"

