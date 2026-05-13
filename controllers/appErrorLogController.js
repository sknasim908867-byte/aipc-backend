import AppErrorLog from "../models/appErrorLog.model.js";

const trim = (v, max) => {
  if (v == null) return undefined;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max) : s;
};

const safeDetails = (d) => {
  if (d == null) return undefined;
  try {
    const s = JSON.stringify(d);
    if (s.length <= 8000) return JSON.parse(s);
    return { _truncated: true, preview: s.slice(0, 8000) };
  } catch {
    return { _error: "unserializable", raw: trim(d, 2000) };
  }
};

const mergeDetails = (body) => {
  const extra = {};
  if (body.componentStack != null) extra.componentStack = trim(body.componentStack, 4000);
  if (body.platform != null) extra.platform = trim(body.platform, 64);
  if (body.ts != null) extra.clientTsRaw = trim(body.ts, 64);
  const merged =
    body.details && typeof body.details === "object" ? { ...body.details, ...extra } : { ...extra };
  if (Object.keys(merged).length === 0) return undefined;
  return safeDetails(merged);
};

const parseClientTs = (ts) => {
  if (ts == null || ts === "") return undefined;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

/**
 * POST /api/v1/logs/app-error
 * Persists mobile/client error telemetry. Always responds 204 so callers stay silent.
 */
export const saveAppErrorLog = async (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const dev = body.device && typeof body.device === "object" ? body.device : {};
    const detailsMerged = mergeDetails(body);

    await AppErrorLog.create({
      context: trim(body.context, 120) || "app",
      code: trim(body.code, 200),
      message: trim(body.message, 4000),
      stack: trim(body.stack, 12000),
      nativeStack: trim(body.nativeStack, 12000),
      userId: trim(body.userId, 64),
      userName: trim(body.userName, 200),
      deviceModel: trim(body.deviceModel ?? dev.modelName ?? dev.deviceModel, 200),
      osName: trim(body.osName ?? dev.osName, 64),
      osVersion: trim(body.osVersion ?? dev.osVersion, 64),
      appVersion: trim(body.appVersion ?? dev.appVersion, 64),
      clientTs: parseClientTs(body.ts),
      device: safeDetails(body.device),
      details: detailsMerged ?? (body.details != null ? safeDetails(body.details) : undefined),
      ip: trim(req.ip || req.connection?.remoteAddress, 128),
      userAgent: trim(req.get("user-agent"), 512),
    });
  } catch (e) {
    if (process.env.NODE_ENV !== "production") {
      console.warn("[AppErrorLog] persist failed:", e?.message);
    }
  }
  res.status(204).end();
};
