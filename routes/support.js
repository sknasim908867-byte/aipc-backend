/**
 * ============================================================
 * SUPPORT CHAT — GZIP MONGO CACHE LAYER  (routes/support.js)
 * ============================================================
 *
 * POST /api/v1/support/ask
 *
 * Cache pipeline:
 *   1. Normalize user message → SHA-256 promptHash
 *   2. MongoDB AiCache lookup:
 *        HIT  → async gunzip → security filter → return (no AI call)
 *        MISS → runSupportChatWaterfall (getGuideResponse)
 *             → security filter
 *             → async gzip → store in AiCache
 *             → return compressed Base64 to client
 *
 * Security:
 *   • stripSensitive() scrubs the user message before the AI ever sees it.
 *   • filterAiResponse() removes any env-secret or credential pattern from
 *     the AI reply BEFORE it is cached or returned.
 *   • Nothing from process.env is ever included in the AI system prompt.
 *
 * Response format matches /api/v1/app-guide/ask for client compatibility:
 *   { success, compressed, answerCompressedBase64, fromCache, fromMongoCache }
 */

import express from "express";
import crypto from "crypto";
import { gunzip, gzip } from "zlib";
import { promisify } from "util";

const gunzipAsync = promisify(gunzip);
const gzipAsync = promisify(gzip);

import { protect } from "../middleware/authMiddleware.js";
import {
    listMySupportTickets,
    createStudentSupportTicket,
    replyToMySupportTicket,
} from "../controllers/studentSupportTicketController.js";
import { filterAiResponse } from "../middleware/aiResponseFilter.js";
import AiCache from "../models/AiCache.js";
import {
    getSupportChatResponse,
    stripSensitive,
    normalizeQuestion,
    shouldCacheGuideAnswer,
} from "../services/aipcGuideService.js";
import { compressTextToBase64 } from "../utils/compression.js";
import {
    AppGuideQuotaError,
    recordAppGuideLlmConsumption,
    getDailyLlmFreeRemaining,
    logAiWalletAuditBeforeRes,
    rollbackAppGuideLlmConsumption,
} from "../services/aiGuideDailyQuota.js";
import User from "../models/userModel.js";
import { normalizeSupportPreferredLanguage } from "../services/supportCacheDb.js";

const router = express.Router();

router.get("/my-tickets", protect, listMySupportTickets);
router.post("/tickets", protect, createStudentSupportTicket);
router.post("/tickets/:id/reply", protect, replyToMySupportTicket);

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * SHA-256 hex digest of a UTF-8 string.
 * @param {string} text
 * @returns {string}
 */
function sha256(text) {
    return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

/**
 * Normalize → lowercase, collapse whitespace, strip sensitive tokens.
 * @param {string} raw
 * @returns {string}
 */
function normalizePrompt(raw) {
    return normalizeQuestion(String(raw || "")).toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Decompress a gzipped Buffer back to a UTF-8 string.
 * Returns null if the buffer is corrupt / not gzip data.
 * @param {Buffer} buf
 * @returns {string | null}
 */
async function safeGunzip(buf) {
    try {
        const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        return (await gunzipAsync(input)).toString("utf8");
    } catch {
        return null;
    }
}

// ─── Route: POST /ask ─────────────────────────────────────────────────────────

/**
 * POST /api/v1/support/ask
 *
 * Body:
 *   message          {string}  — user's support question (required)
 *   preferredLanguage {string} — "English" | "Hindi" (optional; legacy Bengali maps to English server-side)
 *
 * Headers:
 *   x-user-language  {string}  — language hint (optional)
 *   Authorization    {Bearer}  — JWT (required — route is protected)
 */
router.post("/ask", protect, async (req, res) => {
    try {
        // ── 0. Extract & validate input ──────────────────────────────────────
        const rawMessage = String(req.body?.message || "").trim();
        if (rawMessage.length < 2) {
            return res.status(400).json({
                success: false,
                error: "Provide a support message (minimum 2 characters).",
            });
        }

        const uid = req.user?._id || req.user?.id;
        const userId = uid != null ? String(uid) : null;

        const bodyLang = req.body?.preferredLanguage;
        const headerLang =
            req.headers["x-user-language"] || req.headers["x-user-lang"] || "";
        let preferredLanguageRaw =
            bodyLang && String(bodyLang).trim()
                ? String(bodyLang).trim()
                : String(headerLang).trim();

        // Fallback: pull language preference + customAiName from user profile (non-fatal)
        let userCustomAiName = "aipc agent";
        if (userId) {
            try {
                const uProfile = await User.findById(userId)
                    .select("preferredLanguage customAiName")
                    .lean();
                if (!preferredLanguageRaw && typeof uProfile?.preferredLanguage === "string" && uProfile.preferredLanguage.trim()) {
                    preferredLanguageRaw = uProfile.preferredLanguage.trim();
                }
                if (typeof uProfile?.customAiName === "string" && uProfile.customAiName.trim()) {
                    userCustomAiName = uProfile.customAiName.trim();
                }
            } catch {
                /* non-fatal */
            }
        }

        const preferredLanguage = normalizeSupportPreferredLanguage(
            preferredLanguageRaw || "English"
        );

        // ── 1. Sanitize user message — NOTHING from process.env enters the AI ──
        const sanitized = stripSensitive(rawMessage).trim();
        if (!sanitized) {
            return res.status(400).json({
                success: false,
                error: "Message contained only filtered content.",
            });
        }

        // ── 2. Normalize → SHA-256 promptHash ───────────────────────────────
        const normalized = normalizePrompt(sanitized);
        const promptHash = sha256(normalized);

        // ── 3. MongoDB AiCache lookup ────────────────────────────────────────
        const cachedDoc = await AiCache.findOne({ promptHash }).lean();

        if (cachedDoc?.compressedResponse) {
            // HIT: async gunzip → apply security filter → return
            const plain = await safeGunzip(cachedDoc.compressedResponse);

            if (plain) {
                const safeReply = filterAiResponse(plain); // defence-in-depth re-check
                const dailyFreeAiRemaining = userId
                    ? await getDailyLlmFreeRemaining(userId).catch(() => null)
                    : null;

                return res.json({
                    success: true,
                    compressed: true,
                    answerCompressedBase64: await compressTextToBase64(safeReply),
                    fromCache: true,
                    fromMongoCache: true,
                    promptHash,
                    dailyFreeAiRemaining,
                });
            }
            // If decompression fails, fall through to AI call and overwrite the bad entry.
        }

        // ── 4. Cache MISS — atomic reserve + deduct before paid LLM (see beforePaidLlmCall) ──
        let supportLlmAudit = null;
        let result;
        try {
            result = await getSupportChatResponse({
                message: sanitized,
                userLanguageHint: preferredLanguage.slice(0, 32),
                userId,
                priorTurns: [],
                customAiName: userCustomAiName,
                beforePaidLlmCall: userId
                    ? async () => {
                          supportLlmAudit = await recordAppGuideLlmConsumption(userId);
                      }
                    : undefined,
            });
        } catch (flowErr) {
            if (userId && supportLlmAudit) {
                await rollbackAppGuideLlmConsumption(userId, supportLlmAudit).catch(() => {});
            }
            throw flowErr;
        }

        // ── 5. Security filter — remove any env-secret from AI reply ──────────
        let aiReply = String(result.answer || "").trim();
        aiReply = filterAiResponse(aiReply); // ← CRITICAL: env-leak guard

        // ── 6. Gzip-compress the filtered reply & persist to AiCache ──────────
        if (shouldCacheGuideAnswer(aiReply)) {
            const compressedResponse = await gzipAsync(Buffer.from(aiReply, "utf8"), { level: 6 });

            AiCache.findOneAndUpdate(
                { promptHash },
                { $set: { promptHash, compressedResponse, createdAt: new Date() } },
                { upsert: true }
            ).catch((e) => {
                // 11000 = duplicate-key (race condition between two identical concurrent requests)
                if (e?.code !== 11000) {
                    console.warn("[support/ask] AiCache persist failed:", e?.message || e);
                }
            });
        }

        // ── 7. Return compressed response ────────────────────────────────────
        const dailyFreeAiRemaining = userId
            ? await getDailyLlmFreeRemaining(userId).catch(() => null)
            : null;

        logAiWalletAuditBeforeRes(req, supportLlmAudit);
        return res.json({
            success: true,
            compressed: true,
            answerCompressedBase64: await compressTextToBase64(aiReply),
            fromCache: false,
            fromMongoCache: false,
            promptHash,
            dailyFreeAiRemaining,
        });
    } catch (err) {
        if (err instanceof AppGuideQuotaError) {
            return res.status(err.statusCode || 400).json({
                success: false,
                error: err.message,
                code: err.code || "AI_SUPPORT_DAILY_QUOTA",
            });
        }
        console.error("[support/ask] Unhandled error:", err?.message || err);
        return res.status(503).json({
            success: false,
            error: "Support chat is temporarily unavailable. Please try again.",
        });
    }
});

export default router;
