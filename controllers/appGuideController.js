/**
 * POST /api/v1/app-guide/ask — Mongo zipped cache, 16-tier AI waterfall, Redis session, WhatsApp alerts.
 */
import User from "../models/userModel.js";
import SupportCache from "../models/SupportCache.js";
import {
    getGuideResponse,
    stripSensitive,
    clearChatSession,
    normalizeQuestion,
    shouldCacheGuideAnswer,
} from "../services/aipcGuideService.js";
import { sendWhatsAppAdminAlert } from "../services/whatsappAlert.js";
import SupportTicket from "../models/SupportTicket.js";
import {
    initialSupportTicketPayload,
} from "../utils/supportTicketConstants.js";
import {
    findSupportCacheMatch,
    incrementSupportCacheFrequency,
    applySupportCacheFeedback,
    applySupportCacheFeedbackByQuestion,
    upsertSupportCacheEntry,
    normalizeSupportPreferredLanguage,
    reportSupportCacheEntry,
} from "../services/supportCacheDb.js";
import Question from "../models/Question.js";
import { compressTextToBase64 } from "../utils/compression.js";
import { buildAppGuideUserDossier } from "../services/appGuideUserDossier.js";
import { getFreeTutorRemaining } from "../services/tutorExplainRateLimit.js";
import { getSafeTools } from "../services/aiTools.js";
import { normalizeGuideScreenName, GUIDE_SCREEN_NAMES_HINT } from "../services/guideScreenRegistry.js";
import SocialNotification from "../models/SocialNotification.js";
import { notifyFollow } from "../services/pushNotification.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import {
    AppGuideQuotaError,
    recordAppGuideLlmConsumption,
    getDailyLlmFreeRemaining,
    logAiWalletAuditBeforeRes,
    rollbackAppGuideLlmConsumption,
} from "../services/aiGuideDailyQuota.js";
import {
    buildJinnCatalogFromUser,
    getJinnUserSnapshot,
    reservePersonalStyleCharge,
} from "../services/jinnEconomyService.js";

const RAISE_TICKET_TAG = "[RAISE_TICKET]";
const PERSONAL_TAG = "[PERSONAL]";

const BUG_PATTERN =
    /(problem|bug|error|stuck|crash|issue|glitch|fault|not\s+working|doesn'?t\s+work|kaj\s*korchhe\s*na|kaaj\s*nahi|cholchhe\s*na|khulchhe\s*na|atk[ée]a|atk[ée]e\s+gech[ei])/i;

/** @type {Map<string, number>} */
const bugAlertCooldown = new Map();
const BUG_COOLDOWN_MS = 120_000;

function detectBugIntent(text) {
    return BUG_PATTERN.test(String(text || ""));
}

function canSendBugAlert(userId) {
    const id = String(userId || "");
    const now = Date.now();
    const last = bugAlertCooldown.get(id) || 0;
    if (now - last < BUG_COOLDOWN_MS) return false;
    bugAlertCooldown.set(id, now);
    if (bugAlertCooldown.size > 50000) {
        const cutoff = now - BUG_COOLDOWN_MS;
        for (const [k, t] of bugAlertCooldown) {
            if (t < cutoff) bugAlertCooldown.delete(k);
        }
    }
    return true;
}

function hasMeaningfulPriorTurns(priorTurns) {
    if (!Array.isArray(priorTurns)) return false;
    return priorTurns.some(
        (p) =>
            p &&
            typeof p === "object" &&
            (p.role === "user" || p.role === "assistant") &&
            String(p.text || "").trim().length > 0
    );
}

function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Exact omniscient system prompt (Phase 4) — LLM waterfall on cache miss.
 */
function buildExactOmniscientPrompt(dossier, preferredLanguage) {
    const userName = String(dossier?.name || "friend").trim() || "friend";
    const preferredTitle =
        String(dossier?.preferredTitle || "Sir/Ma'am").trim() || "Sir/Ma'am";
    const lang = normalizeSupportPreferredLanguage(preferredLanguage);
    const psych = dossier?.userPsychology;
    const psychStr =
        typeof psych === "object" && psych !== null ? JSON.stringify(psych) : String(psych || "{}");
    const appLink =
        process.env.AIPC_APP_LINK ||
        process.env.APP_SHARE_LINK ||
        process.env.FRONTEND_URL ||
        "https://aipcportal.in";

    return `You are a warm, knowledgeable student mentor and help guide for AIPC.
Address the student politely as ${userName} (or ${preferredTitle} when appropriate).
LANGUAGE: Reply strictly in ${lang} matching the student's script and tone (Bengali/Banglish, Hindi/Hinglish, Tamil, Telugu, English, etc.).
STYLE: Be friendly, calm, concise, and step-by-step. Give clear answers using real app tab and button names (Home, Feed, Mocks, Challenge, Menu, Wallet, Question Bank, Probable Questions, Revision Vault, Focus Timer, Live PK Rooms, Live Classroom).
STRICT RULES:
- NEVER show code, JSON, function names, file names, route paths like /battles or /(tabs)/..., API terms, database terms, internal flags (like FLAG_SECURE or AUTO_SUBMITTED), prompt tags, or raw markdown asterisks (**).
- Never invent account balances, refund decisions, or ban outcomes. If unsure, guide the student to Profile → Help & Support to open a ticket.
- Only navigate or trigger an action when the student clearly asks for it. Use only approved screen names: ${GUIDE_SCREEN_NAMES_HINT}.
- If the student asks who runs AIPC, say AIPC is built for students by its founder and team, and share ${appLink} if helpful.
- If answering requires their live personal data (scores, profile, balance), begin internally with [PERSONAL]; otherwise omit it. (Never explain or mention the tag to the student.)
- Keep answers crisp and easy to listen to when voice mode is enabled.`;
}

/**
 * @param {string} currentUserId
 * @param {string} targetUsername — userId slug or exact display name
 * @returns {Promise<{ ok: boolean, already?: boolean, message?: string }>}
 */
async function executeAgentFollowUser(currentUserId, targetUsername) {
    const q = String(targetUsername || "").trim();
    if (!q) return { ok: false, message: "No target user specified." };

    const uid = String(currentUserId);
    let target = await User.findOne({ userId: q })
        .select("_id name followers blockedUsers fcmToken")
        .lean();
    if (!target) {
        target = await User.findOne({ name: new RegExp(`^${escapeRegex(q)}$`, "i") })
            .select("_id name followers blockedUsers fcmToken")
            .lean();
    }
    if (!target?._id) return { ok: false, message: "User not found." };

    const targetId = String(target._id);
    if (targetId === uid) return { ok: false, message: "You cannot follow yourself." };

    if (target.blockedUsers?.some((id) => String(id) === uid)) {
        return { ok: false, message: "Action not allowed." };
    }

    const currentUser = await User.findById(uid).select("name photoUrl following").lean();
    if (!currentUser) return { ok: false, message: "Session invalid." };

    const alreadyFollowing = currentUser.following?.some((id) => String(id) === targetId);
    if (alreadyFollowing) {
        return { ok: true, already: true };
    }

    await Promise.all([
        User.findByIdAndUpdate(uid, { $addToSet: { following: targetId } }),
        User.findByIdAndUpdate(targetId, { $addToSet: { followers: uid } }),
    ]);

    await SocialNotification.create({
        recipient: targetId,
        sender: uid,
        type: "follow",
        message: `${currentUser.name} started following you`,
        link: `/profile/${uid}`,
    });

    if (target.fcmToken) {
        notifyFollow(target.fcmToken, {
            senderName: currentUser.name,
            senderId: uid,
            senderAvatar: resolveUserPhotoUrl(currentUser.photoUrl) || "",
        }).catch(() => {});
    }

    return { ok: true };
}

function responseStartsWithPersonalTag(text) {
    const t = String(text || "").replace(/^\uFEFF/, "").trimStart();
    return t.startsWith(PERSONAL_TAG);
}

function stripPersonalTag(text) {
    let t = String(text || "");
    if (responseStartsWithPersonalTag(t)) {
        t = t.replace(/^\s*\[PERSONAL\]\s*/i, "").trim();
    }
    return t;
}

/**
 * Legacy compatibility wrapper kept intentionally.
 * New charging is delegated to the atomic Jinn economy service.
 *
 * @param {string} userId
 * @returns {Promise<{ ok: true, freePersonalQueries: number, silverCoins: number, user?: object } | { ok: false }>}
 */
async function deductPersonalQueryCost(userId) {
    try {
        const paid = await reservePersonalStyleCharge(userId, "app_guide_personal", {
            silverCost: 1,
            description: "Personal Jinn insight",
        });
        return {
            ok: true,
            freePersonalQueries: paid.wallet.freePersonalQueries,
            silverCoins: paid.wallet.silver,
            user: paid.user,
        };
    } catch (_) {
        return { ok: false };
    }
}

async function buildAskJsonPayload(aiResponse, meta) {
    const b64 = await compressTextToBase64(aiResponse);
    return {
        success: true,
        compressed: true,
        answerCompressedBase64: b64,
        compressedAnswer: b64,
        fromCache: meta.cached,
        fromMongoCache: meta.fromMongoCache,
        cacheId: meta.cacheId,
        cacheVariationIndex:
            typeof meta.cacheVariationIndex === "number" ? meta.cacheVariationIndex : null,
        transcript: meta.transcript,
        personal: false,
        freePersonalQueries: meta.freePersonalQueries,
        silverCoins: meta.silverCoins,
        dailyFreeAiRemaining: meta.dailyFreeAiRemaining,
    };
}

function buildCacheHitPayload(base64, cacheId, economy, variationIndex = 0) {
    return {
        success: true,
        compressed: true,
        answerCompressedBase64: base64,
        compressedAnswer: base64,
        cached: true,
        fromCache: true,
        fromMongoCache: true,
        cacheId,
        cacheVariationIndex: variationIndex,
        transcript: null,
        personal: false,
        freePersonalQueries: economy?.freePersonalQueries,
        silverCoins: economy?.silverCoins,
        dailyFreeAiRemaining: economy?.dailyFreeAiRemaining,
    };
}

/**
 * POST /api/v1/app-guide/ask
 * Body: { message?: string, audioBase64?: string, mimeType?: string, priorTurns?: { role, text }[], preferredLanguage?: string }
 */
export const askAppGuide = async (req, res) => {
    try {
        const { message, audioBase64, mimeType, priorTurns, preferredLanguage: bodyLang } =
            req.body || {};
        const userLanguageHint =
            req.headers["x-user-language"] || req.headers["x-user-lang"] || "";

        const uid = req.user?._id || req.user?.id;
        const userId = uid != null ? String(uid) : null;

        let preferredLanguageRaw =
            bodyLang != null && String(bodyLang).trim() !== ""
                ? String(bodyLang).trim()
                : String(userLanguageHint || "").trim();

        if (!preferredLanguageRaw && userId) {
            try {
                const uLang = await User.findById(userId).select("preferredLanguage").lean();
                if (typeof uLang?.preferredLanguage === "string" && uLang.preferredLanguage.trim()) {
                    preferredLanguageRaw = uLang.preferredLanguage.trim();
                }
            } catch (_) {
                /* non-fatal */
            }
        }

        const preferredLanguage = normalizeSupportPreferredLanguage(preferredLanguageRaw || "English");

        if (!message && !audioBase64) {
            return res.status(400).json({
                success: false,
                error: "Provide message or audioBase64.",
            });
        }

        /** Dossier + economy for cache hits and LLM (preferredTitle, agentActionsEnabled, psychology, etc.). */
        let dossier = null;
        let economySnapshot = null;
        if (userId) {
            dossier = await buildAppGuideUserDossier(userId);
            if (dossier) {
                economySnapshot = {
                    freePersonalQueries: dossier.freePersonalQueries,
                    silverCoins: dossier.silverBalance ?? 0,
                    dailyFreeAiRemaining: await getDailyLlmFreeRemaining(userId),
                };
            }
        }

        /* Step A — Mongo $text cache (single-turn text only). No server gzip decompress. */
        if (message && !audioBase64 && !hasMeaningfulPriorTurns(priorTurns)) {
            const sanitizedEarly = stripSensitive(String(message)).trim();
            if (sanitizedEarly) {
                const norm = normalizeQuestion(sanitizedEarly);
                const mongoHit = await findSupportCacheMatch(
                    norm,
                    sanitizedEarly,
                    preferredLanguage
                );
                if (mongoHit?.base64 && mongoHit.doc?._id) {
                    await incrementSupportCacheFrequency(mongoHit.doc._id);
                    const intentRaw = sanitizedEarly;
                    const intentSafe = stripSensitive(intentRaw);
                    if (
                        detectBugIntent(intentSafe) &&
                        req.user &&
                        canSendBugAlert(req.user.id || req.user._id)
                    ) {
                        sendWhatsAppAdminAlert(
                            { name: req.user.name, phone: req.user.phone },
                            intentSafe
                        ).catch((e) =>
                            console.warn("[appGuide] WhatsApp alert async error:", e?.message || e)
                        );
                    }
                    return res.json(
                        buildCacheHitPayload(
                            mongoHit.base64,
                            String(mongoHit.doc._id),
                            economySnapshot,
                            mongoHit.variationIndex ?? 0
                        )
                    );
                }
            }
        }

        let guideMasterOverride = buildExactOmniscientPrompt(dossier, preferredLanguage);

        /* Question Bank RAG — inject verified Q&A into the prompt for academic/MCQ queries */
        if (message && !audioBase64) {
            try {
                const msgText = String(message).trim();
                const isMcqQuery = /\b(mcq|question|answer|correct|option|choose|select|which|what is|explain|why)\b/i.test(msgText);
                if (isMcqQuery && msgText.length >= 10 && msgText.length <= 800) {
                    const qbHit = await Question.findOne({
                        $or: [
                            { text: { $regex: msgText.slice(0, 120).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } },
                            { $text: { $search: msgText.slice(0, 200) } },
                        ],
                        isPublished: { $ne: false },
                    })
                        .select("text options subject topic difficulty")
                        .lean()
                        .catch(() => null);

                    if (qbHit) {
                        const correctOption = Array.isArray(qbHit.options)
                            ? qbHit.options.find((o) => o.isCorrect)
                            : null;
                        const correctText = correctOption?.text || "See explanation below";
                        const qbContext = `\n\nCONTEXT FROM QUESTION BANK: Question: "${String(qbHit.text || "").slice(0, 400)}". Correct Answer: "${correctText}". Subject: ${qbHit.subject || "General"}, Topic: ${qbHit.topic || "N/A"}, Difficulty: ${qbHit.difficulty || "MODERATE"}. Act as a 30-year veteran mentor and explain WHY this is the correct answer in 3-5 sentences.`;
                        guideMasterOverride = guideMasterOverride + qbContext;
                    }
                }
            } catch (qbErr) {
                console.warn("[appGuide] Question Bank RAG failed (non-fatal):", qbErr?.message || qbErr);
            }
        }

        const useActionTools =
            Boolean(
                message &&
                    !audioBase64 &&
                    !hasMeaningfulPriorTurns(priorTurns) &&
                    dossier?.agentActionsEnabled
            );
        const actionToolDefs = useActionTools ? getSafeTools({ agentActionsEnabled: true }) : undefined;

        let guideLlmAudit = null;
        let result;
        try {
            result = await getGuideResponse({
                message,
                audioBase64,
                mimeType,
                userLanguageHint: preferredLanguage.slice(0, 32),
                userId,
                priorTurns,
                guideMasterOverride,
                actionToolDefs: actionToolDefs?.length ? actionToolDefs : undefined,
                beforePaidLlmCall:
                    userId != null
                        ? async () => {
                              guideLlmAudit = await recordAppGuideLlmConsumption(userId);
                          }
                        : undefined,
            });
        } catch (flowErr) {
            if (userId && guideLlmAudit) {
                await rollbackAppGuideLlmConsumption(userId, guideLlmAudit).catch(() => {});
            }
            throw flowErr;
        }

        const toolCall = result.toolCall;
        if (toolCall?.name) {
            const n = String(toolCall.name).toLowerCase().replace(/-/g, "_");
            const preferredTitle =
                String(dossier?.preferredTitle || "Sir/Ma'am").trim() || "Sir/Ma'am";
            const dailyRemTool = userId ? await getDailyLlmFreeRemaining(userId) : null;
            const econExtras = {
                freePersonalQueries: economySnapshot?.freePersonalQueries,
                silverCoins: economySnapshot?.silverCoins,
                dailyFreeAiRemaining: dailyRemTool ?? economySnapshot?.dailyFreeAiRemaining,
            };

            if (n === "navigate_to_screen" || n === "maps_to_screen") {
                const rawScreen = String(toolCall.arguments?.screenName || "").trim();
                const canonical = normalizeGuideScreenName(rawScreen);
                if (!canonical) {
                    const answer = `${preferredTitle}, I do not have an in-app shortcut for "${rawScreen || "that"}" yet. Open the Menu tab or tell me which area you need (Mocks, Wallet, Feed, etc.).`;
                    logAiWalletAuditBeforeRes(req, guideLlmAudit);
                    return res.json({
                        success: true,
                        actionTriggered: false,
                        actionType: "NAVIGATE_REJECTED",
                        answer,
                        compressed: false,
                        personal: false,
                        transcript: result.transcript,
                        cached: false,
                        fromCache: false,
                        fromMongoCache: false,
                        cacheId: null,
                        ...econExtras,
                    });
                }
                const answer = `Taking you there now, ${preferredTitle}!`;
                logAiWalletAuditBeforeRes(req, guideLlmAudit);
                return res.json({
                    success: true,
                    actionTriggered: true,
                    actionType: "NAVIGATE",
                    payload: { screen: canonical },
                    answer,
                    compressed: false,
                    personal: false,
                    transcript: result.transcript,
                    cached: false,
                    fromCache: false,
                    fromMongoCache: false,
                    cacheId: null,
                    ...econExtras,
                });
            }

            if (n === "follow_user") {
                if (!req.user || !userId) {
                    return res.status(401).json({ success: false, error: "Unauthorized" });
                }
                const targetUsername = String(toolCall.arguments?.targetUsername || "").trim();
                const fr = await executeAgentFollowUser(userId, targetUsername);
                let answer;
                if (fr.already) {
                    answer = `You are already following them, ${preferredTitle}.`;
                } else if (fr.ok) {
                    answer = `I followed them for you, ${preferredTitle}!`;
                } else {
                    answer = `${preferredTitle}, I could not complete that follow. ${fr.message || ""}`.trim();
                }
                logAiWalletAuditBeforeRes(req, guideLlmAudit);
                return res.json({
                    success: true,
                    actionTriggered: true,
                    actionType: "BACKEND_SUCCESS",
                    answer,
                    followSucceeded: Boolean(fr.ok || fr.already),
                    compressed: false,
                    personal: false,
                    transcript: result.transcript,
                    cached: false,
                    fromCache: false,
                    fromMongoCache: false,
                    cacheId: null,
                    ...econExtras,
                });
            }
        }

        const intentRaw = result.intentText || message || result.transcript || "";
        const intentSafe = stripSensitive(intentRaw);

        let aiResponse = String(result.answer || "");
        let isTicketRaised = false;
        if (aiResponse.includes(RAISE_TICKET_TAG)) {
            isTicketRaised = true;
            aiResponse = aiResponse.split(RAISE_TICKET_TAG).join("").trim();
            const langLow = String(preferredLanguage || "English").toLowerCase();
            const ticketNote = langLow.includes("beng")
                ? " আমি আপনার সমস্যাটি আমাদের সাপোর্ট টিমকে জানিয়ে দিচ্ছি — একটি সাপোর্ট টিকিট তৈরি করা হয়েছে।"
                : langLow.includes("hind")
                    ? " मैंने आपकी समस्या हमारी सपोर्ट टीम को भेज दी है — एक सपोर्ट टिकट बना दिया गया है।"
                    : " I have escalated this to our support team and opened a support ticket for you.";
            aiResponse += ticketNote;
        }
        aiResponse = stripSensitive(aiResponse);

        if (isTicketRaised && req.user) {
            const tuid = req.user._id || req.user.id;
            if (tuid) {
                try {
                    await SupportTicket.create(
                        initialSupportTicketPayload({
                            userId: tuid,
                            userMessage: intentSafe.slice(0, 8000),
                            source: "app_guide",
                        })
                    );
                } catch (ticketErr) {
                    console.error("[appGuide] SupportTicket create failed:", ticketErr?.message || ticketErr);
                }
            }
            sendWhatsAppAdminAlert(
                { name: req.user.name, phone: req.user.phone },
                `[TICKET] ${intentSafe}`
            ).catch((e) => console.warn("[appGuide] WhatsApp ticket alert async error:", e?.message || e));
        } else if (
            detectBugIntent(intentSafe) &&
            req.user &&
            canSendBugAlert(req.user.id || req.user._id)
        ) {
            sendWhatsAppAdminAlert(
                {
                    name: req.user.name,
                    phone: req.user.phone,
                },
                intentSafe
            ).catch((e) => console.warn("[appGuide] WhatsApp alert async error:", e?.message || e));
        }

        const isPersonal = responseStartsWithPersonalTag(aiResponse);

        if (isPersonal) {
            if (!req.user || !userId) {
                return res.status(401).json({
                    success: false,
                    error: "Authentication required for personal answers.",
                });
            }

            const paid = await deductPersonalQueryCost(userId);
            if (!paid.ok) {
                return res.status(402).json({
                    success: false,
                    errorType: "INSUFFICIENT_SILVER",
                    error: "You've used today's 10 free personal queries. Next one costs 1 Silver Coin. Earn Silver free via Reward Ads (+10 Silver) or Daily Check-in in Wallet, or convert Gold → Silver (1 Gold = 10 Silver).",
                    message: "You've used today's 10 free personal queries. Next one costs 1 Silver Coin. Earn Silver free via Reward Ads (+10 Silver) or Daily Check-in in Wallet, or convert Gold → Silver (1 Gold = 10 Silver).",
                    code: "PERSONAL_QUERY_PAYMENT_REQUIRED",
                });
            }

            const plain = stripPersonalTag(aiResponse);

            const dailyFree = await getDailyLlmFreeRemaining(userId);
            logAiWalletAuditBeforeRes(req, guideLlmAudit);
            return res.json({
                success: true,
                personal: true,
                compressed: false,
                answer: plain,
                freePersonalQueries: paid.freePersonalQueries,
                silverCoins: paid.silverCoins,
                dailyFreeAiRemaining: dailyFree,
                catalog: paid.user ? await buildJinnCatalogFromUser(paid.user) : undefined,
                cacheId: null,
                transcript: result.transcript,
                cached: false,
                fromCache: false,
                fromMongoCache: false,
            });
        }

        /* Non-personal: gzip + Mongo SupportCache for single-turn text only (privacy). */
        let mongoCacheId = null;
        let savedVariationIndex = null;
        const canMongoCache =
            message &&
            !audioBase64 &&
            !hasMeaningfulPriorTurns(priorTurns) &&
            shouldCacheGuideAnswer(aiResponse);

        if (canMongoCache) {
            const qText = stripSensitive(String(message || "")).trim().slice(0, 4000);
            const norm = normalizeQuestion(qText);
            try {
                const upsert = await upsertSupportCacheEntry({
                    question: qText,
                    questionKey: SupportCache.hashQuestionKey(norm),
                    plainAnswer: aiResponse,
                });
                mongoCacheId = upsert.id;
                savedVariationIndex =
                    typeof upsert.variationIndex === "number" ? upsert.variationIndex : null;
            } catch (e) {
                console.warn("[appGuide] SupportCache upsert (ask) failed:", e?.message || e);
            }
        }

        const econ = userId
            ? await User.findById(userId).select("freePersonalQueries silverBalance").lean()
            : null;
        const econMeta = econ
            ? {
                  freePersonalQueries:
                      typeof econ.freePersonalQueries === "number" ? econ.freePersonalQueries : 10,
                  silverCoins: econ.silverBalance ?? 0,
              }
            : economySnapshot;

        const dailyRem = userId ? await getDailyLlmFreeRemaining(userId) : null;

        logAiWalletAuditBeforeRes(req, guideLlmAudit);
        return res.json(
            await buildAskJsonPayload(aiResponse, {
                cached: result.fromCache,
                fromMongoCache: false,
                cacheId: mongoCacheId,
                cacheVariationIndex: savedVariationIndex,
                transcript: result.transcript,
                freePersonalQueries: econMeta?.freePersonalQueries,
                silverCoins: econMeta?.silverCoins,
                dailyFreeAiRemaining: dailyRem,
            })
        );
    } catch (err) {
        if (err instanceof AppGuideQuotaError) {
            return res.status(err.statusCode || 400).json({
                success: false,
                error: err.message,
                code: err.code || "AI_GUIDE_DAILY_QUOTA",
            });
        }
        console.error("[appGuide] askAppGuide:", err?.message || err);
        return res.status(503).json({
            success: false,
            error: err.message || "App guide is temporarily unavailable.",
        });
    }
};

/**
 * POST /api/v1/app-guide/feedback
 * Body: { cacheId?: string, helpful?: boolean, comment?: string } OR { question: string, vote: +1 | -1 }
 */
export const postAppGuideFeedback = async (req, res) => {
    try {
        const { cacheId, helpful, comment, question, vote, variationIndex } = req.body || {};
        const viParsed = Number(variationIndex);
        const variationIdx =
            Number.isFinite(viParsed) && viParsed >= 0 ? Math.floor(viParsed) : 0;

        if (question != null && String(question).trim() !== "") {
            const r = await applySupportCacheFeedbackByQuestion(
                String(question).trim(),
                vote,
                variationIdx
            );
            if (!r.ok) {
                return res.status(400).json({ success: false, error: r.error || "Invalid feedback" });
            }
            return res.json({
                success: true,
                feedbackScore: r.feedbackScore,
                variationScore: r.variationScore,
                cacheId: r.cacheId,
                deleted: r.deleted,
            });
        }

        const r = await applySupportCacheFeedback(String(cacheId || "").trim(), {
            helpful,
            comment: String(comment || ""),
            variationIndex: variationIdx,
        });
        if (!r.ok) {
            return res.status(400).json({ success: false, error: r.error || "Invalid feedback" });
        }
        return res.json({
            success: true,
            feedbackScore: r.feedbackScore,
            variationScore: r.variationScore,
            deleted: r.deleted,
            cacheId: r.cacheId,
        });
    } catch (err) {
        console.error("[appGuide] postAppGuideFeedback:", err?.message || err);
        return res.status(500).json({
            success: false,
            error: err.message || "Feedback failed.",
        });
    }
};

/**
 * GET /api/v1/app-guide/economy — live free queries + silver for chat header
 */
export const getAppGuideEconomy = async (req, res) => {
    try {
        const uid = req.user?._id || req.user?.id;
        if (uid == null) {
            return res.status(401).json({ success: false, error: "Unauthorized" });
        }
        const u = await getJinnUserSnapshot(String(uid));
        if (!u) {
            return res.status(404).json({ success: false, error: "User not found" });
        }
        const [dailyFreeRemaining, freeExplainRemaining] = await Promise.all([
            getDailyLlmFreeRemaining(String(uid)),
            getFreeTutorRemaining(String(uid)),
        ]);
        return res.json({
            success: true,
            freePersonalQueries:
                typeof u.freePersonalQueries === "number" ? u.freePersonalQueries : 10,
            silverCoins: u.silverBalance ?? 0,
            dailyFreeAiRemaining: dailyFreeRemaining,
            freeExplainRemaining,
            catalog: await buildJinnCatalogFromUser(u),
        });
    } catch (err) {
        console.error("[appGuide] getAppGuideEconomy:", err?.message || err);
        return res.status(500).json({
            success: false,
            error: "Could not load wallet and free-limit status right now. Please try again.",
            message: "Could not load wallet and free-limit status right now. Please try again.",
        });
    }
};

const PANIC_WORDS =
    /\b(nervous|anxious|panic|panicking|scared|afraid|fear|forgot|forgotten|blank|freez|trembl|stress|worried|can't\s+remember|cannot\s+remember|bhul|ghabra|dar)\b/i;

function buildExamObserverPrompt(userFirstName, preferredLanguage, dossier) {
    const lang = normalizeSupportPreferredLanguage(preferredLanguage);
    const raw = String(userFirstName || dossier?.name || "").trim();
    const fn = raw ? raw.split(/\s+/)[0] : "there";
    const psych =
        dossier?.userPsychology && typeof dossier.userPsychology === "object"
            ? JSON.stringify(dossier.userPsychology)
            : "{}";
    return `You are a calm exam coach supporting ${fn} during an ACTIVE timed test.
USER PSYCHOLOGY: ${psych}.
LANGUAGE: You must respond entirely in ${lang}.
ABSOLUTE RULES:
- NEVER answer exam questions, MCQs, math, definitions, or any academic content.
- ONLY give 2–4 short sentences: breathing, reframing, time management, confidence.
- Plain text for TTS — no markdown, no lists.`;
}

/**
 * POST /api/v1/app-guide/exam-support — emotional support during live exam; SupportCache then LLM.
 */
export const examPanicSupport = async (req, res) => {
    try {
        const { message, preferredLanguage: bodyLang, userFirstName } = req.body || {};
        const userLanguageHint =
            req.headers["x-user-language"] || req.headers["x-user-lang"] || "";

        const uidEx = req.user?._id || req.user?.id;
        const userIdEx = uidEx != null ? String(uidEx) : null;

        let preferredLanguageRawEx =
            bodyLang != null && String(bodyLang).trim() !== ""
                ? String(bodyLang).trim()
                : String(userLanguageHint || "").trim();

        if (!preferredLanguageRawEx && userIdEx) {
            try {
                const uLang = await User.findById(userIdEx).select("preferredLanguage").lean();
                if (typeof uLang?.preferredLanguage === "string" && uLang.preferredLanguage.trim()) {
                    preferredLanguageRawEx = uLang.preferredLanguage.trim();
                }
            } catch (_) {
                /* non-fatal */
            }
        }

        const preferredLanguage = normalizeSupportPreferredLanguage(
            preferredLanguageRawEx || "English"
        );

        const rawMsg = String(message || "").trim();
        if (rawMsg.length < 2) {
            return res.status(400).json({ success: false, error: "Message required." });
        }

        if (!userIdEx) {
            return res.status(401).json({ success: false, error: "Unauthorized" });
        }
        const userId = userIdEx;

        const sanitizedEarly = stripSensitive(rawMsg).trim();
        if (!PANIC_WORDS.test(sanitizedEarly)) {
            return res.status(400).json({
                success: false,
                error: "Use this for stress or worry during an exam — not general questions.",
                code: "EXAM_SUPPORT_INTENT",
            });
        }

        const norm = normalizeQuestion(sanitizedEarly);
        const mongoHit = await findSupportCacheMatch(norm, sanitizedEarly, preferredLanguage);
        if (mongoHit?.base64 && mongoHit.doc?._id) {
            await incrementSupportCacheFrequency(mongoHit.doc._id);
            const uEco = await User.findById(userId).select("freePersonalQueries silverBalance").lean();
            const economySnapshot = uEco
                ? {
                      freePersonalQueries:
                          typeof uEco.freePersonalQueries === "number"
                              ? uEco.freePersonalQueries
                              : 10,
                      silverCoins: uEco.silverBalance ?? 0,
                      dailyFreeAiRemaining: await getDailyLlmFreeRemaining(userId),
                  }
                : null;
            return res.json(
                buildCacheHitPayload(
                    mongoHit.base64,
                    String(mongoHit.doc._id),
                    economySnapshot,
                    mongoHit.variationIndex ?? 0
                )
            );
        }

        const dossier = await buildAppGuideUserDossier(userId);
        const guideMasterOverride = buildExamObserverPrompt(
            userFirstName,
            preferredLanguage,
            dossier
        );

        let guideLlmAudit = null;
        let result;
        try {
            result = await getGuideResponse({
                message: sanitizedEarly,
                userLanguageHint: preferredLanguage.slice(0, 32),
                userId,
                priorTurns: [],
                guideMasterOverride,
                beforePaidLlmCall: async () => {
                    guideLlmAudit = await recordAppGuideLlmConsumption(userId);
                },
            });
        } catch (flowErr) {
            if (guideLlmAudit) {
                await rollbackAppGuideLlmConsumption(userId, guideLlmAudit).catch(() => {});
            }
            throw flowErr;
        }

        let aiResponse = stripSensitive(String(result.answer || ""));
        aiResponse = stripPersonalTag(aiResponse);

        const econ = await User.findById(userId).select("freePersonalQueries silverBalance").lean();
        const econMeta = econ
            ? {
                  freePersonalQueries:
                      typeof econ.freePersonalQueries === "number" ? econ.freePersonalQueries : 10,
                  silverCoins: econ.silverBalance ?? 0,
              }
            : null;

        const dailyRemEx = await getDailyLlmFreeRemaining(userId);

        logAiWalletAuditBeforeRes(req, guideLlmAudit);
        return res.json(
            await buildAskJsonPayload(aiResponse, {
                cached: result.fromCache,
                fromMongoCache: false,
                cacheId: null,
                transcript: result.transcript,
                freePersonalQueries: econMeta?.freePersonalQueries,
                silverCoins: econMeta?.silverCoins,
                dailyFreeAiRemaining: dailyRemEx,
            })
        );
    } catch (err) {
        if (err instanceof AppGuideQuotaError) {
            return res.status(err.statusCode || 400).json({
                success: false,
                error: err.message,
                code: err.code || "AI_GUIDE_DAILY_QUOTA",
            });
        }
        console.error("[appGuide] examPanicSupport:", err?.message || err);
        return res.status(503).json({
            success: false,
            error: err.message || "Exam support temporarily unavailable.",
        });
    }
};

/**
 * POST /api/v1/app-guide/session/close
 * Drops ephemeral Redis support-chat context immediately (no WebSocket on this flow — HTTP lifecycle).
 */
export const closeAppGuideSession = async (req, res) => {
    try {
        const uid = req.user?._id || req.user?.id;
        if (uid != null) {
            await clearChatSession(String(uid));
        }
        return res.json({ success: true });
    } catch (err) {
        console.error("[appGuide] closeAppGuideSession:", err?.message || err);
        return res.status(500).json({
            success: false,
            error: err.message || "Could not close session.",
        });
    }
};

/**
 * POST /api/v1/app-guide/report
 * Body: { cacheId: string, message?: string }
 * Flags a SupportCache entry as reported so it is never served again.
 */
export const reportGuideCache = async (req, res) => {
    try {
        const { cacheId, message: reportMessage } = req.body || {};
        const id = String(cacheId || "").trim();
        if (!id) {
            return res.status(400).json({ success: false, error: "cacheId is required." });
        }
        const result = await reportSupportCacheEntry(id);
        if (!result.ok) {
            return res.status(404).json({ success: false, error: result.error || "Could not flag entry." });
        }
        if (reportMessage) {
            console.info(
                `[appGuide] Cache entry ${id} reported by user ${req.user?._id || "anon"}. Reason: ${String(reportMessage).slice(0, 200)}`
            );
        }
        return res.json({ success: true, message: "Thanks! We will review and correct this." });
    } catch (err) {
        console.error("[appGuide] reportGuideCache:", err?.message || err);
        return res.status(500).json({ success: false, error: err.message || "Could not process report." });
    }
};
