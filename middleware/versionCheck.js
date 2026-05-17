/**
 * middleware/versionCheck.js
 * ────────────────────────────────────────────────────────────────────────────
 * Global version-gate middleware.
 *
 * Reads the `x-app-version` header sent by mobile clients and compares it
 * against the MIN_APP_VERSION environment variable (semver, e.g. "1.2.0").
 *
 * If the client version is below the minimum, responds with HTTP 426
 * (Upgrade Required) and includes the Play Store URL so the app can surface
 * a Force Update screen.
 *
 * Requests without the header (web clients, Postman, health probes) are
 * allowed through — this gate targets mobile releases only.
 */

const MIN_APP_VERSION = process.env.MIN_APP_VERSION || '1.0.0';
const PLAY_STORE_URL =
  process.env.PLAY_STORE_URL ||
  'market://details?id=in.aipcportal.app';

function parseSemver(version) {
  const parts = String(version || '0.0.0')
    .split('.')
    .map((p) => parseInt(p, 10) || 0);
  return {
    major: parts[0] || 0,
    minor: parts[1] || 0,
    patch: parts[2] || 0,
  };
}

function isOutdated(clientVersion, minVersion) {
  const c = parseSemver(clientVersion);
  const m = parseSemver(minVersion);

  if (c.major !== m.major) return c.major < m.major;
  if (c.minor !== m.minor) return c.minor < m.minor;
  return c.patch < m.patch;
}

export default function versionCheck(req, res, next) {
  // Skip OPTIONS preflight and health probes
  if (req.method === 'OPTIONS') return next();

  const clientVersion = req.headers['x-app-version'];

  // No header → not a mobile client (web / Postman / health probe) — allow
  if (!clientVersion) return next();

  if (isOutdated(clientVersion, MIN_APP_VERSION)) {
    return res.status(426).json({
      success: false,
      message: 'App update required. Please update to continue.',
      minVersion: MIN_APP_VERSION,
      playStoreUrl: PLAY_STORE_URL,
    });
  }

  next();
}
