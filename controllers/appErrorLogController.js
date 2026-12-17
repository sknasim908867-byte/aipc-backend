import AppErrorLog from "../models/appErrorLog.model.js";

const trim = (v, max) => {
  if (v == null) return undefined;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max) : s;
};

/** Expo Go reports SDK version (e.g. 54.0.8), not AIPC app semver (5.0.x). */
function isExpoSdkAppVersion(appVersion) {
  const v = String(appVersion ?? "").trim();
  if (!v) return false;
  const major = parseInt(v.split(".")[0], 10);
  return Number.isFinite(major) && major >= 50;
}

function isRnfbNativeModuleNoise(message) {
  const msg = String(message ?? "");
  return (
    msg.includes("RNFBAppModule not found") ||
    msg.includes("Native module RNFBAppModule") ||
    (msg.includes("RNFB") && msg.includes("not found"))
  );
}

const RNFB_OPTIONS_NULL = "Cannot read property 'options' of null";

function stackHintsRnFirebase(stack, nativeStack) {
  const combined = `${stack ?? ""} ${nativeStack ?? ""}`.toLowerCase();
  return (
    combined.includes("crashlytics") ||
    combined.includes("invertase") ||
    combined.includes("rnfb") ||
    combined.includes("firebase") ||
    combined.includes("index.android.bundle")
  );
}

function isRnfbCrashlyticsInitNoise(message, stack, nativeStack) {
  const msg = String(message ?? "");
  if (!msg.includes(RNFB_OPTIONS_NULL)) return false;
  if (stackHintsRnFirebase(stack, nativeStack)) return true;
  return true;
}

function isFacebookSdkInitNoise(message) {
  const msg = String(message ?? "");
  if (msg.includes("HostObject::get for prop 'FBAccessToken'")) return true;
  return (
    msg.includes("FBAccessToken") &&
    (msg.includes("SDK has not been initialized") ||
      msg.includes("FacebookSdk.sdkInitialize"))
  );
}

function isExpectedLoginFailureNoise(body) {
  if (!body || typeof body !== "object") return false;
  const context = String(body.context ?? "");
  if (!context.startsWith("login_")) return false;

  const details =
    body.details && typeof body.details === "object" ? body.details : {};
  const status =
    details.responseStatus ?? details.responseData?.status ?? body.code;
  if (status === 403 || status === "403") return true;

  const apiMsg = String(
    details.responseData?.message ?? body.message ?? "",
  ).toLowerCase();
  if (apiMsg.includes("account suspended") || apiMsg.includes("suspended")) {
    return true;
  }
  if (apiMsg.includes("banned") || apiMsg.includes("device block")) return true;

  return false;
}

/** Bank list fetch failures — handled in UI, not production crashes. */
function isBankListFetchNoise(message, stack) {
  const msg = String(message ?? "").trim();
  if (/^List Fetch Error:?$/i.test(msg)) return true;
  if (/^List Fetch Error:/i.test(msg) && msg.length < 80) return true;
  const stk = String(stack ?? "");
  if (
    /^List Fetch Error:?$/i.test(msg) &&
    stk.includes("normalizeErr") &&
    stk.includes("reportCrash")
  ) {
    return true;
  }
  return false;
}

/** Drop Expo Go / RN Firebase / login noise — not actionable production crashes. */
function isNoiseClientLog(body) {
  if (!body || typeof body !== "object") return false;
  if (isRnfbNativeModuleNoise(body.message)) return true;
  if (
    isRnfbCrashlyticsInitNoise(body.message, body.stack, body.nativeStack)
  ) {
    return true;
  }
  if (isFacebookSdkInitNoise(body.message)) return true;
  if (isExpectedLoginFailureNoise(body)) return true;
  if (isBankListFetchNoise(body.message, body.stack)) return true;
  const appVer = body.appVersion ?? body.device?.appVersion;
  if (isExpoSdkAppVersion(appVer)) return true;
  return false;
}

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
    if (isNoiseClientLog(body)) {
      return res.status(204).end();
    }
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

/** Shared Mongo filter for purgeNoiseAppCrashes — keep in sync with isNoiseClientLog. */
export function buildNoiseAppCrashMongoFilter() {
  return {
    $or: [
      { message: { $regex: /RNFBAppModule not found/i } },
      { message: { $regex: /Native module RNFBAppModule/i } },
      { message: { $regex: /Cannot read property 'options' of null/i } },
      { message: { $regex: /HostObject::get for prop 'FBAccessToken'/i } },
      {
        $and: [
          { message: { $regex: /FBAccessToken/i } },
          {
            message: {
              $regex: /SDK has not been initialized|FacebookSdk\.sdkInitialize/i,
            },
          },
        ],
      },
      { message: { $regex: /^List Fetch Error:?$/i } },
      {
        $and: [
          { context: { $regex: /^login_/i } },
          { message: { $regex: /403|suspended|banned/i } },
        ],
      },
      {
        $and: [
          { context: { $regex: /^login_/i } },
          { "details.responseStatus": 403 },
        ],
      },
      { appVersion: { $regex: /^5[4-9]\.\d+\.\d+$/ } },
      { appVersion: { $regex: /^[6-9]\d\.\d+\.\d+$/ } },
    ],
  };
}
