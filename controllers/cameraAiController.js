import fs from "fs/promises";
import {
    deleteCameraModelObject,
    getCameraAiConfigDoc,
    issueModelLease,
    rotateCameraModelKey,
    serializeAdminCameraConfig,
    serializePublicCameraConfig,
    updateCameraAiConfig,
    uploadEncryptedCameraModel,
} from "../services/cameraAiService.js";
import {
    R2_CONTEXT_FEED,
    getClient,
    getBucketName,
} from "../services/r2Storage.js";
import { GetObjectCommand } from "@aws-sdk/client-s3";

function ok(res, data, message = "OK") {
    res.setHeader("Cache-Control", "no-store");
    return res.json({ success: true, message, data });
}

function fail(res, status, message) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(status).json({ success: false, message });
}

// ── Public / Authenticated App Endpoints ──────────────────────────────────────

/** GET /api/v1/camera/config — Feature switches & model metadata (NO keys, NO R2 URLs). */
export async function getPublicCameraConfig(req, res) {
    try {
        const doc = await getCameraAiConfigDoc(false);
        res.setHeader("Cache-Control", "private, max-age=60");
        return res.json({
            success: true,
            data: serializePublicCameraConfig(doc),
        });
    } catch (e) {
        console.error("[CameraAI.getPublicCameraConfig]", e?.message || e);
        return fail(res, 500, "Could not load camera configuration.");
    }
}

/**
 * POST /api/v1/camera/models/:modelId/lease
 * Authenticated endpoint issuing a short-lived presigned R2 URL + AES-256-GCM DEK over TLS.
 */
export async function postLeaseCameraModel(req, res) {
    try {
        const modelId = String(req.params.modelId || "").trim();
        const result = await issueModelLease({
            modelId,
            userId: req.user?._id || req.user?.id || "",
            deviceId: req.headers["x-device-id"] || req.body?.deviceId || "",
            appVersion: req.headers["x-app-version"] || req.body?.appVersion || "",
            timestampHeader: req.headers["x-aipc-ts"] || req.body?.ts || "",
            certSha256Header: req.headers["x-aipc-cert-sha256"] || req.body?.certSha256 || "",
        });
        if (result.status !== 200) {
            return fail(res, result.status, result.message);
        }
        return ok(res, result.lease, "Model lease issued.");
    } catch (e) {
        console.error("[CameraAI.postLeaseCameraModel]", e?.message || e);
        return fail(res, 500, "Failed to issue camera model lease.");
    }
}

/**
 * GET /api/v1/camera/manifest — API-served camera filter/music catalog from Feed R2.
 */
export async function getCameraManifestProxy(req, res) {
    try {
        const client = getClient(R2_CONTEXT_FEED);
        const bucket = getBucketName(R2_CONTEXT_FEED);
        const r2Res = await client.send(
            new GetObjectCommand({ Bucket: bucket, Key: "camera/manifest.json" })
        );
        const chunks = [];
        for await (const chunk of r2Res.Body) chunks.push(chunk);
        const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.setHeader("Cache-Control", "private, max-age=1800");
        return res.json(json);
    } catch (e) {
        console.warn("[CameraAI.getCameraManifestProxy]", e?.message || e);
        return fail(res, 502, "Camera filter manifest unavailable.");
    }
}

// ── Admin Control Endpoints ───────────────────────────────────────────────────

export async function adminGetCameraAiConfig(req, res) {
    try {
        const doc = await getCameraAiConfigDoc(true);
        return ok(res, serializeAdminCameraConfig(doc));
    } catch (e) {
        return fail(res, 500, e?.message || "Failed to load camera AI config.");
    }
}

export async function adminPutCameraAiConfig(req, res) {
    try {
        const actor = req.user?.email || req.user?.name || String(req.user?._id || "admin");
        const data = await updateCameraAiConfig(req.body || {}, actor);
        return ok(res, data, "Camera AI settings saved.");
    } catch (e) {
        return fail(res, 500, e?.message || "Failed to save camera AI config.");
    }
}

export async function adminUploadCameraModel(req, res) {
    const tmpPath = req.file?.path;
    try {
        const modelId = String(req.params.modelId || "").trim();
        if (!tmpPath) {
            return fail(res, 400, "Upload a .task or .tflite model file (field name: file).");
        }
        const plainBuf = await fs.readFile(tmpPath);
        const actor = req.user?.email || req.user?.name || String(req.user?._id || "admin");
        const data = await uploadEncryptedCameraModel({
            modelId,
            plainBuf,
            originalName: req.file?.originalname || "",
            updatedBy: actor,
        });
        return ok(res, data, `Encrypted ${modelId} uploaded to private R2.`);
    } catch (e) {
        console.error("[CameraAI.adminUploadCameraModel]", e?.message || e);
        return fail(res, 400, e?.message || "Model upload failed.");
    } finally {
        if (tmpPath) {
            await fs.unlink(tmpPath).catch(() => {});
        }
    }
}

export async function adminRotateCameraModelKey(req, res) {
    try {
        const modelId = String(req.params.modelId || "").trim();
        const actor = req.user?.email || req.user?.name || String(req.user?._id || "admin");
        const data = await rotateCameraModelKey(modelId, actor);
        return ok(res, data, `Rotated encryption key for ${modelId}.`);
    } catch (e) {
        console.error("[CameraAI.adminRotateCameraModelKey]", e?.message || e);
        return fail(res, 400, e?.message || "Key rotation failed.");
    }
}

export async function adminDeleteCameraModel(req, res) {
    try {
        const modelId = String(req.params.modelId || "").trim();
        const purgeR2 = req.query?.purge !== "0";
        const data = await deleteCameraModelObject(modelId, { purgeR2 });
        return ok(res, data, purgeR2 ? `Removed ${modelId} from R2.` : `Disabled ${modelId}.`);
    } catch (e) {
        return fail(res, 400, e?.message || "Failed to delete model.");
    }
}
