/**
 * ============================================================
 * 🚀 PM2 ECOSYSTEM CONFIG — AIPC TITAN (1GB VPS Optimized)
 * ============================================================
 * IMPORTANT (PM2): Use ONLY this `.cjs` file. Do not pass `ecosystem.config.js`
 * to PM2 — with `"type":"module"` PM2 tries require() and fails (ERR_REQUIRE_ESM).
 *
 * Usage:
 *   pm2 start ecosystem.config.cjs
 *   pm2 reload ecosystem.config.cjs --update-env
 *   pm2 logs aipc-backend
 *   pm2 monit
 * ============================================================
 */

const fs = require("fs");
const NODE_CANDIDATES = [
  "/home/ubuntu/.nvm/versions/node/v20.20.0/bin/node",
  "/home/ubuntu/.nvm/versions/node/v20.19.5/bin/node",
];
const NVM_NODE_PATH = NODE_CANDIDATES.find((p) => fs.existsSync(p)) || "node";

module.exports = {
  apps: [
    {
      name: "aipc-backend",
      script: "server.js",

      // ── Working directory — MUST be set so all relative .env paths resolve correctly ──
      // Without this, PM2 uses the directory from which `pm2 start` was called,
      // which causes `import 'dotenv/config'` and `env_file` to silently fail
      // ("injecting env (0)").
      cwd: __dirname,

      // PM2 uses /usr/bin/node unless set; prefer NVM Node 20 on deploy VPS.
      interpreter: NVM_NODE_PATH,

      // ── Single instance (1GB VPS: 2 forks/workers fight on :5000 or OOM-thrash) ──
      instances: 1,
      exec_mode: "fork",

      // ── Node.js runtime flags ──────────────────────────────────────────────
      // DANGER: NEVER add --gc-global or --optimize-for-size here.
      //   --gc-global       → forces full GC on every major allocation (100%+ CPU with 0 users)
      //   --optimize-for-size → slower JIT code, measurably degrades throughput
      node_args: [
        "--max-old-space-size=380",   // 1GB VPS: forces GC at 342MB (not 460MB). Native allocs are extra.
        "--max-semi-space-size=32",   // Reduced young-gen: smaller GC pauses
        "--expose-gc",                // Enables global.gc() for scheduled low-traffic GC
      ],

      // ── Environment ────────────────────────────────────────────────────────
      // Resolved relative to `cwd` (__dirname) so this always finds the correct
      // file regardless of which directory `pm2 start` is run from.
      // Rename .env → .env.production on the server and update this path, OR
      // keep using .env (works for a single-environment VPS deployment).
      env_file: ".env",
      env: {
        NODE_ENV: "production",
        PORT: 5000,
        UV_THREADPOOL_SIZE: 8,         // 2-core VPS: 8 threads optimal (32 wastes ~200MB stack)
        HEALTH_QUICK_DEFAULT: "1",     // /health returns instantly unless ?full=1
        HEALTH_DEEP_CACHE_MS: "15000",
        BEHIND_NGINX: "1",             // nginx gzips — skip Express compression (saves CPU)
        COMPRESSION_ENABLED: "false",
        SUPERCACHE_DISABLE_L1_FANOUT: "1",
        AUTH_USER_CACHE_TTL_SEC: "60",
        AUTH_USER_L1_MAX: "200",
        CACHE_ENABLED: "true",
        CPU_OVERLOAD_THRESHOLD: "92",
        LAG_OVERLOAD_THRESHOLD: "1200",
      },

      // ── Auto-restart on memory pressure ───────────────────────────────────
      max_memory_restart: "480M",    // Backend has heavy deps (geoip+firebase+sharp) — restart above 480MB

      // ── Restart policy ────────────────────────────────────────────────────
      restart_delay: 5000,              // Wait 5s before restarting (avoid rapid loops)
      max_restarts: 50,                 // Allow 50 restarts; 10 was too low for crash-loop safety
      min_uptime: "30s",                // Must stay up 30s to not count as crash restart
      autorestart: true,
      exp_backoff_restart_delay: 100,   // Exponential backoff: 100ms, 200ms, 400ms... prevents thundering herd

      // ── Daily restart at 3 AM IST (low traffic) to clear memory fragmentation ──
      cron_restart: "30 21 * * *",      // 21:30 UTC = 03:00 IST

      // ── Logging ────────────────────────────────────────────────────────────
      out_file: "./logs/pm2-out.log",
      error_file: "./logs/pm2-err.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs: true,

      // ── Graceful shutdown ─────────────────────────────────────────────────
      kill_timeout: 10000,              // 10s for in-flight requests to drain
      listen_timeout: 8000,

      // ── Watch (off in production) ─────────────────────────────────────────
      watch: false,

      // ── Source maps ───────────────────────────────────────────────────────
      source_map_support: false,
    },
    {
      name: "aipc-ai-worker",
      script: "workers/aiJobWorker.js",
      cwd: __dirname,
      interpreter: NVM_NODE_PATH,
      instances: 1,
      exec_mode: "fork",
      node_args: [
        "--max-old-space-size=380",
        "--max-semi-space-size=32",
      ],
      env_file: ".env",
      env: {
        NODE_ENV: "production",
        AI_JOB_WORKER_CONCURRENCY: "2",
      },
      max_memory_restart: "420M",
      restart_delay: 5000,
      max_restarts: 50,
      min_uptime: "30s",
      autorestart: true,
      out_file: "./logs/pm2-ai-worker-out.log",
      error_file: "./logs/pm2-ai-worker-err.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs: true,
      kill_timeout: 30_000,
      watch: false,
    },
  ],
};
