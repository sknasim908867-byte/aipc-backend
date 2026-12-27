import mongoose from "mongoose";

export const CAMERA_MODEL_IDS = [
    "face_landmarker",
    "pose_landmarker",
    "hair_segmenter",
    "selfie_segmenter",
];

export const DEFAULT_CAMERA_MODELS = [
    {
        modelId: "face_landmarker",
        label: "Face Beauty Landmarker (478pt)",
        fileName: "face_landmarker.task",
        description: "On-demand 478-point 3D face mesh for beauty warp, lips, eyes & makeup.",
        enabled: true,
        version: 1,
        r2Key: "",
        sizeBytes: 0,
        plainSha256: "",
        cipherSha256: "",
        encryptedKeyEnvelope: "",
    },
    {
        modelId: "selfie_segmenter",
        label: "Portrait Bokeh & Aura Segmenter (256px)",
        fileName: "selfie_segmenter.tflite",
        description: "Person/background mask for DSLR blur & skin protection.",
        enabled: true,
        version: 1,
        r2Key: "",
        sizeBytes: 0,
        plainSha256: "",
        cipherSha256: "",
        encryptedKeyEnvelope: "",
    },
    {
        modelId: "hair_segmenter",
        label: "Salon Hair Color Segmenter (512px)",
        fileName: "hair_segmenter.tflite",
        description: "512x512 hair segmentation mask for live hair dye & shine.",
        enabled: true,
        version: 1,
        r2Key: "",
        sizeBytes: 0,
        plainSha256: "",
        cipherSha256: "",
        encryptedKeyEnvelope: "",
    },
    {
        modelId: "pose_landmarker",
        label: "Full-Body Pose Tracker (33pt)",
        fileName: "pose_landmarker_lite.task",
        description: "33-point full-body skeleton & body AR FX (kept OFF by default).",
        enabled: false,
        version: 1,
        r2Key: "",
        sizeBytes: 0,
        plainSha256: "",
        cipherSha256: "",
        encryptedKeyEnvelope: "",
    },
];

const cameraModelSchema = new mongoose.Schema(
    {
        modelId: {
            type: String,
            required: true,
            enum: CAMERA_MODEL_IDS,
            trim: true,
        },
        label: { type: String, required: true, trim: true },
        fileName: { type: String, default: "", trim: true },
        description: { type: String, default: "", trim: true },
        enabled: { type: Boolean, default: false },
        version: { type: Number, default: 1, min: 1 },
        r2Key: { type: String, default: "", trim: true },
        sizeBytes: { type: Number, default: 0, min: 0 },
        plainSha256: { type: String, default: "", trim: true },
        cipherSha256: { type: String, default: "", trim: true },
        /** Server-only AES-256-GCM wrapped DEK envelope. Never exposed in public/admin JSON. */
        encryptedKeyEnvelope: { type: String, default: "" },
        uploadedAt: { type: Date, default: null },
        updatedBy: { type: String, default: "" },
    },
    { _id: false }
);

const cameraSecuritySchema = new mongoose.Schema(
    {
        requireAuthForModels: { type: Boolean, default: true },
        requireDeviceId: { type: Boolean, default: true },
        requireFreshTimestamp: { type: Boolean, default: true },
        /** Enable after entering your Play App Signing + upload keystore SHA-256 digests. */
        enforceSignatureCheck: { type: Boolean, default: false },
        allowedCertSha256s: { type: [String], default: [] },
        signedUrlTtlSeconds: { type: Number, default: 120, min: 30, max: 600 },
        maxDownloadsPerUserPerHour: { type: Number, default: 20, min: 1, max: 200 },
        minAppVersion: { type: String, default: "", trim: true },
        allowDiskCache: { type: Boolean, default: true },
    },
    { _id: false }
);

const cameraAiConfigSchema = new mongoose.Schema(
    {
        singletonKey: { type: String, default: "default", unique: true },
        /** Master kill switch for all R2-hosted AI camera models. */
        aiCameraEnabled: { type: Boolean, default: true },
        /** Visual tracker masks/mesh/skeleton/badge — OFF by default per owner request. */
        trackerMasksEnabled: { type: Boolean, default: false },
        /** Full-body 33pt pose tracking & Body FX tab — OFF by default. */
        bodyTrackingEnabled: { type: Boolean, default: false },
        /** AR Hairstyle overlay picker — OFF by default. */
        arHairstylesEnabled: { type: Boolean, default: false },
        /** Core beauty warp & makeup (uses on-demand face_landmarker from R2). */
        beautyAiEnabled: { type: Boolean, default: true },
        /** Salon hair color dye (uses on-demand hair_segmenter from R2). */
        hairAiEnabled: { type: Boolean, default: true },
        /** Portrait bokeh blur (uses on-demand selfie_segmenter from R2). */
        bgBlurEnabled: { type: Boolean, default: true },
        /** Bump automatically whenever models or toggles change. */
        manifestVersion: { type: Number, default: 1 },
        models: { type: [cameraModelSchema], default: DEFAULT_CAMERA_MODELS },
        security: { type: cameraSecuritySchema, default: () => ({}) },
        downloadStats: {
            totalLeases: { type: Number, default: 0 },
            deniedLeases: { type: Number, default: 0 },
            signatureMismatchCount: { type: Number, default: 0 },
            lastLeaseAt: { type: Date, default: null },
            lastMismatchCertSha256: { type: String, default: "" },
            lastMismatchAt: { type: Date, default: null },
            perModel: {
                face_landmarker: { type: Number, default: 0 },
                pose_landmarker: { type: Number, default: 0 },
                hair_segmenter: { type: Number, default: 0 },
                selfie_segmenter: { type: Number, default: 0 },
            },
        },
    },
    { timestamps: true }
);

export default mongoose.models.CameraAiConfig
    || mongoose.model("CameraAiConfig", cameraAiConfigSchema);
