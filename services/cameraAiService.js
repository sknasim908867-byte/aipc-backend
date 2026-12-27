import crypto from "crypto";
import {
    GetObjectCommand,
    DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import CameraAiConfig, {
    CAMERA_MODEL_IDS,
    DEFAULT_CAMERA_MODELS,
} from "../models/CameraAiConfig.js";
import {
    R2_CONTEXT_DEFAULT,
    getBucketName,
    getClient,
    putR2Object,
} from "./r2Storage.js";

const MAGIC_BYTES = Buffer.from("APCM", "ascii");
const FORMAT_VERSION = 1;
const IV_LEN = 12;
const TAG_LEN = 16;
const MODEL_KEY_PREFIX = "camera-secure/models/";
const CONFIG_CACHE_TTL_MS = 60_000;
const TIMESTAMP_DRIFT_MS = 5 * 60 * 1000;

let _cachedConfig = null;
let _cachedAt = 0;

/**
 * In-memory sliding window per userId:modelId/all for hourly lease limits.
 * Small bounded Map — pruned lazily on writes.
 */
const _userLeaseBuckets = new Map();

function deriveKek() {
    const dedicated = String(process.env.CAMERA_MODEL_MASTER_KEY || "").trim();
    const base = dedicated || `${process.env.JWT_SECRET || ""}:aipc-camera-kek-v1`;
    if (!dedicated && !process.env.JWT_SECRET) {
        throw new Error("CAMERA_MODEL_MASTER_KEY or JWT_SECRET is required for model vault encryption.");
    }
    return crypto.createHash("sha256").update(base).digest();
}

export function sha256Hex(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Encrypts a raw MediaPipe .task / .tflite buffer with a fresh 256-bit AES-GCM DEK.
 * Wire format: [4B "APCM"][1B version=1][12B IV][ciphertext][16B GCM auth tag]
 */
export function encryptModelBuffer(plainBuf) {
    const dek = crypto.randomBytes(32);
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv("aes-256-gcm", dek, iv);
    const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    const encBuf = Buffer.concat([
        MAGIC_BYTES,
        Buffer.from([FORMAT_VERSION]),
        iv,
        ciphertext,
        tag,
    ]);
    return {
        encBuf,
        dek,
        plainSha256: sha256Hex(plainBuf),
        cipherSha256: sha256Hex(encBuf),
        encryptedKeyEnvelope: wrapDek(dek),
    };
}

/** Reverses encryptModelBuffer — used for roundtrip verification & key rotation. */
export function decryptModelBuffer(encBuf, dekBuf) {
    if (!Buffer.isBuffer(encBuf) || encBuf.length <= 5 + IV_LEN + TAG_LEN) {
        throw new Error("Invalid encrypted model payload.");
    }
    if (!encBuf.subarray(0, 4).equals(MAGIC_BYTES)) {
        throw new Error("Encrypted model magic mismatch.");
    }
    if (encBuf[4] !== FORMAT_VERSION) {
        throw new Error(`Unsupported encrypted model format version: ${encBuf[4]}`);
    }
    const ivStart = 5;
    const ctStart = ivStart + IV_LEN;
    const tagStart = encBuf.length - TAG_LEN;
    const iv = encBuf.subarray(ivStart, ctStart);
    const ciphertext = encBuf.subarray(ctStart, tagStart);
    const tag = encBuf.subarray(tagStart);
    const decipher = crypto.createDecipheriv("aes-256-gcm", dekBuf, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function wrapDek(dekBuf) {
    const kek = deriveKek();
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv("aes-256-gcm", kek, iv);
    const ct = Buffer.concat([cipher.update(dekBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

export function unwrapDek(envelope) {
    const parts = String(envelope || "").split(":");
    if (parts.length !== 4 || parts[0] !== "v1") {
        throw new Error("Invalid model key envelope.");
    }
    const kek = deriveKek();
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const ct = Buffer.from(parts[3], "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", kek, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function normalizeCertDigest(raw) {
    return String(raw || "")
        .trim()
        .replace(/:/g, "")
        .replace(/\s+/g, "")
        .toUpperCase();
}

export function invalidateCameraConfigCache() {
    _cachedConfig = null;
    _cachedAt = 0;
}

function ensureAllModelSlots(doc) {
    const existing = new Map((doc.models || []).map((m) => [m.modelId, m]));
    let changed = false;
    for (const def of DEFAULT_CAMERA_MODELS) {
        if (!existing.has(def.modelId)) {
            doc.models.push({ ...def });
            changed = true;
        }
    }
    return changed;
}

export async function getCameraAiConfigDoc(bypassCache = false) {
    if (!bypassCache && _cachedConfig && Date.now() - _cachedAt < CONFIG_CACHE_TTL_MS) {
        return _cachedConfig;
    }
    let doc = await CameraAiConfig.findOne({ singletonKey: "default" }).lean();
    if (!doc) {
        const created = await CameraAiConfig.create({
            singletonKey: "default",
            models: DEFAULT_CAMERA_MODELS.map((m) => ({ ...m })),
        });
        doc = created.toObject();
    } else if (!Array.isArray(doc.models) || doc.models.length < DEFAULT_CAMERA_MODELS.length) {
        const live = await CameraAiConfig.findOne({ singletonKey: "default" });
        if (live && ensureAllModelSlots(live)) {
            await live.save();
            doc = live.toObject();
        }
    }
    _cachedConfig = doc;
    _cachedAt = Date.now();
    return doc;
}

/** Public JSON for mobile app — NEVER includes r2Key, presigned URLs, or DEK envelopes. */
export function serializePublicCameraConfig(doc) {
    const sec = doc?.security || {};
    return {
        aiCameraEnabled: doc?.aiCameraEnabled !== false,
        trackerMasksEnabled: Boolean(doc?.trackerMasksEnabled),
        bodyTrackingEnabled: Boolean(doc?.bodyTrackingEnabled),
        arHairstylesEnabled: Boolean(doc?.arHairstylesEnabled),
        beautyAiEnabled: doc?.beautyAiEnabled !== false,
        hairAiEnabled: doc?.hairAiEnabled !== false,
        bgBlurEnabled: doc?.bgBlurEnabled !== false,
        manifestVersion: Number(doc?.manifestVersion || 1),
        allowDiskCache: sec.allowDiskCache !== false,
        minAppVersion: String(sec.minAppVersion || ""),
        models: (doc?.models || []).map((m) => ({
            modelId: m.modelId,
            label: m.label,
            enabled: Boolean(m.enabled && m.r2Key && m.encryptedKeyEnvelope),
            readyOnServer: Boolean(m.r2Key && m.encryptedKeyEnvelope),
            version: Number(m.version || 1),
            sizeBytes: Number(m.sizeBytes || 0),
            cipherSha256: m.cipherSha256 ? String(m.cipherSha256) : "",
        })),
        updatedAt: doc?.updatedAt || null,
    };
}

/** Admin JSON — shows full metadata & stats, NEVER exposes encryptedKeyEnvelope or raw DEK. */
export function serializeAdminCameraConfig(doc) {
    const sec = doc?.security || {};
    return {
        aiCameraEnabled: doc?.aiCameraEnabled !== false,
        trackerMasksEnabled: Boolean(doc?.trackerMasksEnabled),
        bodyTrackingEnabled: Boolean(doc?.bodyTrackingEnabled),
        arHairstylesEnabled: Boolean(doc?.arHairstylesEnabled),
        beautyAiEnabled: doc?.beautyAiEnabled !== false,
        hairAiEnabled: doc?.hairAiEnabled !== false,
        bgBlurEnabled: doc?.bgBlurEnabled !== false,
        manifestVersion: Number(doc?.manifestVersion || 1),
        security: {
            requireAuthForModels: sec.requireAuthForModels !== false,
            requireDeviceId: sec.requireDeviceId !== false,
            requireFreshTimestamp: sec.requireFreshTimestamp !== false,
            enforceSignatureCheck: Boolean(sec.enforceSignatureCheck),
            allowedCertSha256s: Array.isArray(sec.allowedCertSha256s) ? sec.allowedCertSha256s : [],
            signedUrlTtlSeconds: Number(sec.signedUrlTtlSeconds || 120),
            maxDownloadsPerUserPerHour: Number(sec.maxDownloadsPerUserPerHour || 20),
            minAppVersion: String(sec.minAppVersion || ""),
            allowDiskCache: sec.allowDiskCache !== false,
        },
        models: (doc?.models || []).map((m) => ({
            modelId: m.modelId,
            label: m.label,
            fileName: m.fileName || "",
            description: m.description || "",
            enabled: Boolean(m.enabled),
            uploaded: Boolean(m.r2Key && m.encryptedKeyEnvelope),
            version: Number(m.version || 1),
            r2Key: m.r2Key || "",
            sizeBytes: Number(m.sizeBytes || 0),
            plainSha256: m.plainSha256 || "",
            cipherSha256: m.cipherSha256 || "",
            uploadedAt: m.uploadedAt || null,
            updatedBy: m.updatedBy || "",
        })),
        downloadStats: doc?.downloadStats || {
            totalLeases: 0,
            deniedLeases: 0,
            signatureMismatchCount: 0,
            lastLeaseAt: null,
            perModel: {},
        },
        updatedAt: doc?.updatedAt || null,
    };
}

function compareSemver(a, b) {
    const pa = String(a || "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "").split(".").map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i += 1) {
        const av = pa[i] || 0;
        const bv = pb[i] || 0;
        if (av > bv) return 1;
        if (av < bv) return -1;
    }
    return 0;
}

export function checkUserLeaseQuota(userId, maxPerHour) {
    const now = Date.now();
    const windowMs = 60 * 60 * 1000;
    const key = String(userId || "anon");
    let timestamps = _userLeaseBuckets.get(key) || [];
    timestamps = timestamps.filter((ts) => now - ts < windowMs);
    if (timestamps.length >= maxPerHour) {
        _userLeaseBuckets.set(key, timestamps);
        return false;
    }
    timestamps.push(now);
    _userLeaseBuckets.set(key, timestamps);
    if (_userLeaseBuckets.size > 5000) {
        for (const [k, arr] of _userLeaseBuckets) {
            if (!arr.some((ts) => now - ts < windowMs)) _userLeaseBuckets.delete(k);
        }
    }
    return true;
}

function isModelFeatureEnabled(doc, modelId) {
    if (doc.aiCameraEnabled === false) return false;
    if (modelId === "pose_landmarker") return Boolean(doc.bodyTrackingEnabled);
    if (modelId === "hair_segmenter") return doc.hairAiEnabled !== false;
    if (modelId === "selfie_segmenter") return doc.bgBlurEnabled !== false || doc.beautyAiEnabled !== false;
    if (modelId === "face_landmarker") return doc.beautyAiEnabled !== false;
    return true;
}

async function recordDenied(certSha = "") {
    const update = { $inc: { "downloadStats.deniedLeases": 1 } };
    if (certSha) {
        update.$inc["downloadStats.signatureMismatchCount"] = 1;
        update.$set = {
            "downloadStats.lastMismatchCertSha256": certSha.slice(0, 64),
            "downloadStats.lastMismatchAt": new Date(),
        };
    }
    await CameraAiConfig.updateOne({ singletonKey: "default" }, update).catch(() => {});
    invalidateCameraConfigCache();
}

export async function issueModelLease({
    modelId,
    userId,
    deviceId,
    appVersion,
    timestampHeader,
    certSha256Header,
}) {
    if (!CAMERA_MODEL_IDS.includes(modelId)) {
        return { status: 404, message: "Unknown camera AI model." };
    }

    const doc = await getCameraAiConfigDoc(false);
    const sec = doc.security || {};

    if (!isModelFeatureEnabled(doc, modelId)) {
        await recordDenied();
        return { status: 403, message: "This camera AI feature is currently turned off by admin." };
    }

    const model = (doc.models || []).find((m) => m.modelId === modelId);
    if (!model || !model.enabled) {
        await recordDenied();
        return { status: 403, message: "This camera AI model is disabled." };
    }
    if (!model.r2Key || !model.encryptedKeyEnvelope) {
        return { status: 404, message: "Camera AI model is not uploaded to R2 yet." };
    }

    if (sec.requireDeviceId !== false) {
        const cleanDev = String(deviceId || "").trim();
        if (cleanDev.length < 6) {
            await recordDenied();
            return { status: 403, message: "Valid device identifier required." };
        }
    }

    if (sec.minAppVersion && appVersion && compareSemver(appVersion, sec.minAppVersion) < 0) {
        await recordDenied();
        return { status: 426, message: `Update app to ${sec.minAppVersion} or newer for AI camera.` };
    }

    if (sec.requireFreshTimestamp !== false) {
        const tsNum = Number(timestampHeader);
        if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > TIMESTAMP_DRIFT_MS) {
            await recordDenied();
            return { status: 403, message: "Expired or invalid camera security timestamp." };
        }
    }

    const incomingCert = normalizeCertDigest(certSha256Header);
    const allowed = (sec.allowedCertSha256s || []).map(normalizeCertDigest).filter(Boolean);
    if (allowed.length > 0) {
        if (!incomingCert || !allowed.includes(incomingCert)) {
            console.warn(`[CameraAI] APK signing cert mismatch for user=${userId} cert=${incomingCert || "MISSING"}`);
            if (sec.enforceSignatureCheck) {
                await recordDenied(incomingCert || "MISSING");
                return { status: 403, message: "App signature verification failed. Please install the official AIPC App." };
            }
            // Audit-only mode when enforceSignatureCheck is false
            await CameraAiConfig.updateOne(
                { singletonKey: "default" },
                {
                    $inc: { "downloadStats.signatureMismatchCount": 1 },
                    $set: {
                        "downloadStats.lastMismatchCertSha256": (incomingCert || "MISSING").slice(0, 64),
                        "downloadStats.lastMismatchAt": new Date(),
                    },
                }
            ).catch(() => {});
        }
    }

    const maxPerHr = Math.min(200, Math.max(1, Number(sec.maxDownloadsPerUserPerHour || 20)));
    if (!checkUserLeaseQuota(userId, maxPerHr)) {
        await recordDenied();
        return { status: 429, message: "Camera AI download limit reached. Try again later." };
    }

    const ttlSec = Math.min(600, Math.max(30, Number(sec.signedUrlTtlSeconds || 120)));
    const client = getClient(R2_CONTEXT_DEFAULT);
    const bucket = getBucketName(R2_CONTEXT_DEFAULT);
    const signedUrl = await getSignedUrl(
        client,
        new GetObjectCommand({ Bucket: bucket, Key: model.r2Key }),
        { expiresIn: ttlSec }
    );
    const dekBuf = unwrapDek(model.encryptedKeyEnvelope);

    await CameraAiConfig.updateOne(
        { singletonKey: "default" },
        {
            $inc: {
                "downloadStats.totalLeases": 1,
                [`downloadStats.perModel.${modelId}`]: 1,
            },
            $set: { "downloadStats.lastLeaseAt": new Date() },
        }
    ).catch(() => {});

    return {
        status: 200,
        lease: {
            modelId: model.modelId,
            version: Number(model.version || 1),
            sizeBytes: Number(model.sizeBytes || 0),
            plainSha256: String(model.plainSha256 || ""),
            cipherSha256: String(model.cipherSha256 || ""),
            url: signedUrl,
            expiresInSec: ttlSec,
            keyB64: dekBuf.toString("base64"),
            alg: "AES-256-GCM",
            magic: "APCM",
            allowDiskCache: sec.allowDiskCache !== false,
        },
    };
}

export async function uploadEncryptedCameraModel({ modelId, plainBuf, originalName, updatedBy }) {
    if (!CAMERA_MODEL_IDS.includes(modelId)) {
        throw new Error(`Invalid modelId: ${modelId}`);
    }
    if (!Buffer.isBuffer(plainBuf) || plainBuf.length < 1024) {
        throw new Error("Model file appears empty or corrupt.");
    }

    let doc = await CameraAiConfig.findOne({ singletonKey: "default" });
    if (!doc) {
        doc = await CameraAiConfig.create({
            singletonKey: "default",
            models: DEFAULT_CAMERA_MODELS.map((m) => ({ ...m })),
        });
    }
    ensureAllModelSlots(doc);

    const slot = doc.models.find((m) => m.modelId === modelId);
    const prevKey = slot.r2Key || "";
    const nextVersion = slot.r2Key ? Number(slot.version || 1) + 1 : Number(slot.version || 1);
    const rand = crypto.randomBytes(8).toString("hex");
    const r2Key = `${MODEL_KEY_PREFIX}${modelId}/v${nextVersion}_${rand}.enc`;

    const { encBuf, plainSha256, cipherSha256, encryptedKeyEnvelope } = encryptModelBuffer(plainBuf);

    // Upload encrypted ciphertext to private default R2 bucket (never exposed via public URL)
    await putR2Object({
        key: r2Key,
        body: encBuf,
        contentType: "application/octet-stream",
        cacheControl: "private, no-store",
        context: R2_CONTEXT_DEFAULT,
    });

    slot.r2Key = r2Key;
    slot.fileName = originalName || slot.fileName;
    slot.version = nextVersion;
    slot.sizeBytes = encBuf.length;
    slot.plainSha256 = plainSha256;
    slot.cipherSha256 = cipherSha256;
    slot.encryptedKeyEnvelope = encryptedKeyEnvelope;
    slot.uploadedAt = new Date();
    slot.updatedBy = String(updatedBy || "admin");

    doc.manifestVersion = Number(doc.manifestVersion || 1) + 1;
    await doc.save();
    invalidateCameraConfigCache();

    // Best-effort cleanup of superseded encrypted object
    if (prevKey && prevKey !== r2Key) {
        try {
            const client = getClient(R2_CONTEXT_DEFAULT);
            const bucket = getBucketName(R2_CONTEXT_DEFAULT);
            await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: prevKey }));
        } catch (err) {
            console.warn("[CameraAI] Old model cleanup warning:", err?.message);
        }
    }

    return serializeAdminCameraConfig(doc.toObject());
}

export async function rotateCameraModelKey(modelId, updatedBy) {
    if (!CAMERA_MODEL_IDS.includes(modelId)) {
        throw new Error(`Invalid modelId: ${modelId}`);
    }
    const doc = await CameraAiConfig.findOne({ singletonKey: "default" });
    if (!doc) throw new Error("Camera config not found.");
    const slot = doc.models.find((m) => m.modelId === modelId);
    if (!slot || !slot.r2Key || !slot.encryptedKeyEnvelope) {
        throw new Error("Model has not been uploaded to R2 yet.");
    }

    const client = getClient(R2_CONTEXT_DEFAULT);
    const bucket = getBucketName(R2_CONTEXT_DEFAULT);
    const obj = await client.send(new GetObjectCommand({ Bucket: bucket, Key: slot.r2Key }));
    const chunks = [];
    for await (const chunk of obj.Body) chunks.push(chunk);
    const oldEncBuf = Buffer.concat(chunks);
    const oldDek = unwrapDek(slot.encryptedKeyEnvelope);
    const plainBuf = decryptModelBuffer(oldEncBuf, oldDek);

    return uploadEncryptedCameraModel({
        modelId,
        plainBuf,
        originalName: slot.fileName,
        updatedBy: updatedBy || "admin:rotate",
    });
}

export async function deleteCameraModelObject(modelId, { purgeR2 = true } = {}) {
    if (!CAMERA_MODEL_IDS.includes(modelId)) {
        throw new Error(`Invalid modelId: ${modelId}`);
    }
    const doc = await CameraAiConfig.findOne({ singletonKey: "default" });
    if (!doc) throw new Error("Camera config not found.");
    const slot = doc.models.find((m) => m.modelId === modelId);
    if (!slot) throw new Error("Model slot not found.");

    const oldKey = slot.r2Key;
    slot.enabled = false;
    if (purgeR2 && oldKey) {
        try {
            const client = getClient(R2_CONTEXT_DEFAULT);
            const bucket = getBucketName(R2_CONTEXT_DEFAULT);
            await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: oldKey }));
        } catch (err) {
            console.warn("[CameraAI] R2 delete warning:", err?.message);
        }
        slot.r2Key = "";
        slot.sizeBytes = 0;
        slot.plainSha256 = "";
        slot.cipherSha256 = "";
        slot.encryptedKeyEnvelope = "";
        slot.uploadedAt = null;
    }
    doc.manifestVersion = Number(doc.manifestVersion || 1) + 1;
    await doc.save();
    invalidateCameraConfigCache();
    return serializeAdminCameraConfig(doc.toObject());
}

export async function updateCameraAiConfig(payload = {}, updatedBy = "admin") {
    let doc = await CameraAiConfig.findOne({ singletonKey: "default" });
    if (!doc) {
        doc = await CameraAiConfig.create({
            singletonKey: "default",
            models: DEFAULT_CAMERA_MODELS.map((m) => ({ ...m })),
        });
    }
    ensureAllModelSlots(doc);

    const boolFields = [
        "aiCameraEnabled",
        "trackerMasksEnabled",
        "bodyTrackingEnabled",
        "arHairstylesEnabled",
        "beautyAiEnabled",
        "hairAiEnabled",
        "bgBlurEnabled",
    ];
    for (const f of boolFields) {
        if (typeof payload[f] === "boolean") doc[f] = payload[f];
    }

    if (Array.isArray(payload.models)) {
        for (const incoming of payload.models) {
            if (!incoming || !CAMERA_MODEL_IDS.includes(incoming.modelId)) continue;
            const slot = doc.models.find((m) => m.modelId === incoming.modelId);
            if (!slot) continue;
            if (typeof incoming.enabled === "boolean") slot.enabled = incoming.enabled;
            if (typeof incoming.label === "string" && incoming.label.trim()) slot.label = incoming.label.trim().slice(0, 80);
            slot.updatedBy = String(updatedBy);
        }
    }

    if (payload.security && typeof payload.security === "object") {
        const s = payload.security;
        doc.security = doc.security || {};
        if (typeof s.requireAuthForModels === "boolean") doc.security.requireAuthForModels = s.requireAuthForModels;
        if (typeof s.requireDeviceId === "boolean") doc.security.requireDeviceId = s.requireDeviceId;
        if (typeof s.requireFreshTimestamp === "boolean") doc.security.requireFreshTimestamp = s.requireFreshTimestamp;
        if (typeof s.enforceSignatureCheck === "boolean") doc.security.enforceSignatureCheck = s.enforceSignatureCheck;
        if (typeof s.allowDiskCache === "boolean") doc.security.allowDiskCache = s.allowDiskCache;
        if (Array.isArray(s.allowedCertSha256s)) {
            doc.security.allowedCertSha256s = s.allowedCertSha256s
                .map(normalizeCertDigest)
                .filter((x) => /^[0-9A-F]{64}$/.test(x));
        }
        if (Number.isFinite(Number(s.signedUrlTtlSeconds))) {
            doc.security.signedUrlTtlSeconds = Math.min(600, Math.max(30, Math.round(Number(s.signedUrlTtlSeconds))));
        }
        if (Number.isFinite(Number(s.maxDownloadsPerUserPerHour))) {
            doc.security.maxDownloadsPerUserPerHour = Math.min(200, Math.max(1, Math.round(Number(s.maxDownloadsPerUserPerHour))));
        }
        if (typeof s.minAppVersion === "string") {
            doc.security.minAppVersion = s.minAppVersion.trim().slice(0, 24);
        }
    }

    doc.manifestVersion = Number(doc.manifestVersion || 1) + 1;
    await doc.save();
    invalidateCameraConfigCache();
    return serializeAdminCameraConfig(doc.toObject());
}
