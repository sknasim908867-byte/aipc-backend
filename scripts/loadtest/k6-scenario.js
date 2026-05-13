/**
 * k6 load profile for AIPC backend (public read paths; no auth required).
 *
 * Install: https://k6.io/docs/get-started/installation/
 *
 * Examples:
 *   set K6_BASE_URL=https://api.yourdomain.com
 *   k6 run scripts/loadtest/k6-scenario.js
 *
 *   # Override target (~83 RPS ≈ 1000 users × 5 req/min IF each user were a unique IP)
 *   k6 run -e TARGET_RPS=40 scripts/loadtest/k6-scenario.js
 *
 * What to watch while this runs:
 * - Server: `pm2 monit`, `free -h`, swap usage, `pm2 logs aipc-backend --lines 80`
 * - MongoDB Atlas: connections, Operation/s, Slow Query log, CPU
 * - Redis (Upstash): commands/sec, latency, errors / throttling
 *
 * Caveats:
 * - All k6 traffic usually shares ONE egress IP → hits apiLimiter as one client (JWT routes
 *   use per-user keys; this script uses mostly unauthenticated paths).
 * - GET /api/v1/system/bootstrap is limited to 100 requests / 15 min / IP — keep
 *   INCLUDE_BOOTSTRAP=0 (default) for sustained tests.
 * - HEAD /api/v1/system/health is cheap (no DB body). GET /health triggers diagnostics (heavier).
 */

import http from "k6/http";
import { check, sleep } from "k6";
import { randomIntBetween } from "https://jslib.k6.io/k6-utils/1.2.0/index.js";

const BASE = __ENV.K6_BASE_URL || __ENV.BASE_URL;
if (!BASE) {
  throw new Error('Set K6_BASE_URL or BASE_URL (e.g. https://api.example.com)');
}

const TARGET_RPS = Number(__ENV.TARGET_RPS || '40');
const INCLUDE_BOOTSTRAP = __ENV.INCLUDE_BOOTSTRAP === '1';

export const options = {
  scenarios: {
    /** Steady request rate (models aggregate traffic; not 1000 physical phones). */
    arrival: {
      executor: 'constant-arrival-rate',
      rate: Math.max(1, Math.floor(TARGET_RPS)),
      timeUnit: '1s',
      duration: __ENV.DURATION || '5m',
      preAllocatedVUs: Number(__ENV.PRE_ALLOC_VUS || '100'),
      maxVUs: Number(__ENV.MAX_VUS || '400'),
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<5000'],
  },
};

function pickPath() {
  const r = Math.random();
  if (INCLUDE_BOOTSTRAP && r < 0.02) {
    return { method: 'GET', path: '/api/v1/system/bootstrap' };
  }
  const x = INCLUDE_BOOTSTRAP ? (r - 0.02) / 0.98 : r;
  if (x < 0.45) return { method: 'HEAD', path: '/api/v1/system/health' };
  if (x < 0.9) return { method: 'GET', path: '/api/v1/feed?page=1&limit=10' };
  return { method: 'GET', path: '/api/v1/tutorials?page=1&limit=20' };
}

export default function () {
  const { method, path } = pickPath();
  const url = `${BASE.replace(/\/+$/, '')}${path}`;
  const params = {
    headers: {
      Accept: 'application/json',
    },
    tags: { name: path.split('?')[0] },
  };

  let res;
  if (method === 'HEAD') {
    res = http.head(url, params);
  } else {
    res = http.get(url, params);
  }

  check(res, {
    'status ok': (r) => r.status >= 200 && r.status < 400,
  });

  /** Light jitter so VUs are not perfectly in sync. */
  sleep(randomIntBetween(50, 200) / 1000);
}
