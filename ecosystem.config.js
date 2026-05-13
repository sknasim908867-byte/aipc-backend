/**
 * ============================================================
 * PM2 ECOSYSTEM CONFIG — AIPC BACKEND (1GB VPS Optimized)
 * ESM variant of ecosystem.config.cjs for environments that
 * require native ES module syntax (e.g. "type": "module" in
 * package.json). Both files must be kept in sync.
 * ============================================================
 * Usage:
 *   pm2 start ecosystem.config.js
 *   pm2 reload ecosystem.config.js --update-env   ← zero-downtime restart
 *   pm2 logs aipc-backend
 *   pm2 monit
 * ============================================================
 */

export default {
  apps: [
    {
      name: "aipc-backend",
      script: "./server.js",

      // ── Single instance (Socket.io sticky-session requirement) ────────────
      instances: 1,
      exec_mode: "fork",

      // ── Node.js runtime flags ─────────────────────────────────────────────
      // DANGER: NEVER add --gc-global or --optimize-for-size here.
      //   --gc-global       → forces full GC on every major allocation (100%+ CPU with 0 users)
      //   --optimize-for-size → slower JIT code, measurably degrades throughput
      node_args: [
        "--max-old-space-size=512",
        "--expose-gc",
        "--max-semi-space-size=64",
      ],

      // ── Environment ───────────────────────────────────────────────────────
      env_file: ".env.production",
      env: {
        NODE_ENV:            "production",
        PORT:                5000,
        UV_THREADPOOL_SIZE:  8,      // libuv thread pool for crypto / fs / dns (default 4 is too low)
      },

      // ── Auto-restart on memory pressure ──────────────────────────────────
      max_memory_restart: "512M",

      // ── Restart policy ────────────────────────────────────────────────────
      restart_delay:              5000,   // 5s before restart (prevents rapid crash-loops)
      max_restarts:               50,     // Allow 50 restarts before giving up
      min_uptime:                 "30s",  // Must stay up 30s to count as healthy start
      autorestart:                true,
      exp_backoff_restart_delay:  100,    // Exponential backoff: 100ms → 200ms → 400ms…

      // ── Daily restart at 3 AM IST to clear memory fragmentation ──────────
      cron_restart: "30 21 * * *",        // 21:30 UTC = 03:00 IST

      // ── Logging ───────────────────────────────────────────────────────────
      out_file:        "./logs/pm2-out.log",
      error_file:      "./logs/pm2-err.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs:      true,

      // ── Graceful shutdown ─────────────────────────────────────────────────
      kill_timeout:    10000,             // 10s to drain in-flight requests
      listen_timeout:  8000,

      // ── Watch (off in production) ─────────────────────────────────────────
      watch: false,

      source_map_support: false,
    },
  ],
};
