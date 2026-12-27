/**
 * Encrypt MediaPipe AI camera models with AES-256-GCM, upload to private R2 (R2_BUCKET_NAME),
 * update CameraAiConfig in MongoDB, and verify decrypt roundtrip SHA-256.
 *
 * Usage:
 *   node scripts/upload-camera-models-secure-r2.mjs [models-dir]
 */
import dotenv from "dotenv";
import fs from "fs/promises";
import path from "path";
import mongoose from "mongoose";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import {
    R2_CONTEXT_DEFAULT,
    getBucketName,
    getClient,
} from "../services/r2Storage.js";
import {
    decryptModelBuffer,
    sha256Hex,
    unwrapDek,
    uploadEncryptedCameraModel,
} from "../services/cameraAiService.js";
import CameraAiConfig from "../models/CameraAiConfig.js";

dotenv.config();

const MODELS = [
    { modelId: "face_landmarker", fileName: "face_landmarker.task" },
    { modelId: "selfie_segmenter", fileName: "selfie_segmenter.tflite" },
    { modelId: "hair_segmenter", fileName: "hair_segmenter.tflite" },
    { modelId: "pose_landmarker", fileName: "pose_landmarker_lite.task" },
];

async function main() {
    const modelsDir = path.resolve(
        process.argv[2] || "../aipc-app/android/app/src/main/assets"
    );

    if (!process.env.MONGO_URI) {
        throw new Error("MONGO_URI is required in .env");
    }
    await mongoose.connect(process.env.MONGO_URI);
    console.log("Connected to MongoDB");

    const client = getClient(R2_CONTEXT_DEFAULT);
    const bucket = getBucketName(R2_CONTEXT_DEFAULT);
    console.log("Target private R2 bucket:", bucket);

    for (const m of MODELS) {
        const fullPath = path.join(modelsDir, m.fileName);
        const plainBuf = await fs.readFile(fullPath);
        const expectedSha = sha256Hex(plainBuf);
        console.log(`\nEncrypting & uploading ${m.modelId} (${m.fileName}, ${plainBuf.length} bytes)...`);

        await uploadEncryptedCameraModel({
            modelId: m.modelId,
            plainBuf,
            originalName: m.fileName,
            updatedBy: "cli:upload-camera-models-secure-r2",
        });

        const doc = await CameraAiConfig.findOne({ singletonKey: "default" }).lean();
        const slot = doc.models.find((x) => x.modelId === m.modelId);
        if (!slot?.r2Key) throw new Error(`Missing r2Key after upload for ${m.modelId}`);

        // Verify roundtrip from R2
        const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: slot.r2Key }));
        const chunks = [];
        for await (const chunk of res.Body) chunks.push(chunk);
        const downloadedEnc = Buffer.concat(chunks);
        if (sha256Hex(downloadedEnc) !== slot.cipherSha256) {
            throw new Error(`Cipher SHA-256 mismatch for ${m.modelId}`);
        }
        const dek = unwrapDek(slot.encryptedKeyEnvelope);
        const decrypted = decryptModelBuffer(downloadedEnc, dek);
        if (sha256Hex(decrypted) !== expectedSha) {
            throw new Error(`Plaintext SHA-256 roundtrip mismatch for ${m.modelId}`);
        }

        console.log(
            `  OK v${slot.version} -> ${slot.r2Key} | enc=${slot.sizeBytes}B | plainSha=${expectedSha.slice(0, 12)}… | verified!`
        );
    }

    // Ensure tracker masks and body tracking start OFF per owner preference
    await CameraAiConfig.updateOne(
        { singletonKey: "default" },
        {
            $set: {
                trackerMasksEnabled: false,
                bodyTrackingEnabled: false,
                arHairstylesEnabled: false,
            },
        }
    );

    const finalDoc = await CameraAiConfig.findOne({ singletonKey: "default" }).lean();
    console.log("\nFinal CameraAiConfig flags:", {
        aiCameraEnabled: finalDoc.aiCameraEnabled,
        trackerMasksEnabled: finalDoc.trackerMasksEnabled,
        bodyTrackingEnabled: finalDoc.bodyTrackingEnabled,
        arHairstylesEnabled: finalDoc.arHairstylesEnabled,
        beautyAiEnabled: finalDoc.beautyAiEnabled,
        hairAiEnabled: finalDoc.hairAiEnabled,
        bgBlurEnabled: finalDoc.bgBlurEnabled,
        manifestVersion: finalDoc.manifestVersion,
    });

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error("FAILED:", err?.message || err);
    try { await mongoose.disconnect(); } catch {}
    process.exit(1);
});
