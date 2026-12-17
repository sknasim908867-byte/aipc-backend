/**
 * AI MCQ generation — background job processor (BullMQ worker).
 * Runs the full generation pipeline (including phased batches) off the HTTP thread.
 */
import crypto from "node:crypto";
import mongoose from "mongoose";
import { generateMcqsFromText } from "./aiGenerationService.js";
import { cacheWallet } from "./activityTracker.js";
import {
    refundAiMcqGeneration,
} from "./jinnEconomyService.js";
import { runPredictiveMcqPipeline } from "./predictiveMcqPipeline.js";
import {
    saveMcqGenerationCheckpoint,
    loadMcqGenerationCheckpoint,
    clearMcqGenerationCheckpoint,
    isRecoverableCheckpoint,
    getMinRecoverableQuestionCount,
    checkpointWizardMatches,
    AI_MCQ_MIN_RECOVERABLE,
} from "./aiMcqCheckpointService.js";
import { ONBOARDING_DIAGNOSTIC_QUESTION_COUNT } from "../constants/onboardingDiagnostic.js";
import { buildOnboardingFallbackQuestions } from "./onboardingDiagnosticFallback.js";
import {
    generateOnboardingDiagnosticPhase1,
    generateOnboardingDiagnosticPhase2,
    generateOnboardingDiagnosticPhase3,
    topUpOnboardingDiagnosticQuestions,
    topUpOnboardingDiagnosticToFullCount,
} from "./onboardingDiagnosticService.js";
import { buildShuffledMcqOptions } from "./mcqOptionShuffle.js";
import { logAiMcqGenerationSafe } from "./aiMcqUsageLogger.js";

const makeOptId = () => crypto.randomBytes(4).toString("hex");
const AI_MCQ_EXPLANATION_MAX_CHARS = 800;
const INVALID_CORRECT_INDEX = -1;

function stripMcqDisplayMarkdown(text) {
    return String(text ?? "")
        .replace(/\*\*/g, "")
        .replace(/\*/g, "")
        .replace(/#/g, "")
        .replace(/_/g, "")
        .replace(/\s{2,}/g, " ")
        .trim();
}

function normalizeCorrectIndex(raw, numOptions, optionTexts = []) {
    if (numOptions < 2) return INVALID_CORRECT_INDEX;
    if (typeof raw === "number" && Number.isFinite(raw)) {
        const i = Math.trunc(raw);
        if (i >= 0 && i < numOptions) return i;
        return INVALID_CORRECT_INDEX;
    }
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return INVALID_CORRECT_INDEX;
        const textMatchIdx = optionTexts.findIndex(
            (opt) => opt.trim().toLowerCase() === trimmed.toLowerCase(),
        );
        if (textMatchIdx >= 0) return textMatchIdx;
        const cleaned = trimmed.replace(/^option\s+/i, "").trim();
        if (/^\d+$/.test(cleaned)) {
            const idx = parseInt(cleaned, 10);
            if (idx >= 0 && idx < numOptions) return idx;
        }
        const c = cleaned.toUpperCase().charAt(0);
        if (c >= "A" && c <= "Z") {
            const i = c.charCodeAt(0) - 65;
            if (i >= 0 && i < numOptions) return i;
        }
    }
    return INVALID_CORRECT_INDEX;
}

function resolveRowExplanation(row) {
    if (row.explanation != null && row.explanation !== "") return String(row.explanation);
    const sol = row.solution;
    if (typeof sol === "string") return sol;
    if (sol && typeof sol.text === "string") return sol.text;
    return "";
}

function mapRowToQuestion(row) {
    const qText = stripMcqDisplayMarkdown((row.question || row.text || "").trim());
    const rawOpts = Array.isArray(row.options) ? row.options : [];
    const optionTexts = rawOpts.map((o) => {
        if (typeof o === "string") return stripMcqDisplayMarkdown(o.trim());
        if (o && typeof o.text === "string") return stripMcqDisplayMarkdown(o.text.trim());
        return stripMcqDisplayMarkdown(String(o ?? "").trim());
    }).filter(Boolean);

    if (optionTexts.length < 2) return null;
    if (qText.length < 4 && optionTexts.join("").length < 8) return null;

    const rawAnswer = row.correctAnswer !== undefined ? row.correctAnswer : (row.correct !== undefined ? row.correct : row.answer);
    const correctIdx = normalizeCorrectIndex(rawAnswer, optionTexts.length, optionTexts);
    if (correctIdx === INVALID_CORRECT_INDEX) return null;

    const explanation = stripMcqDisplayMarkdown(resolveRowExplanation(row)).slice(0, AI_MCQ_EXPLANATION_MAX_CHARS);
    const difficulty = ["Easy", "Moderate", "Hard"].includes(row.difficulty) ? row.difficulty : "Moderate";
    const topic = String(row.topic || row.chapter || "General").trim() || "General";
    const qType = String(row.questionType || row.type || "MCQ").trim();

    return {
        _id: new mongoose.Types.ObjectId(),
        text: qText || "Question",
        type: qType === "single" ? "MCQ" : qType,
        difficulty,
        marks: 4,
        negativeMarks: 1,
        options: buildShuffledMcqOptions(optionTexts, correctIdx, makeOptId),
        solution: { text: explanation },
        topic,
        tags: Array.isArray(row.tags) && row.tags.length ? row.tags : [topic],
    };
}

function mapRowsToQuestions(rows) {
    const questions = [];
    for (const row of rows || []) {
        const q = mapRowToQuestion(row);
        if (q) questions.push(q);
    }
    return questions;
}

function diagQuestionsToRows(diagQuestions) {
    return (diagQuestions || []).map((q) => ({
        question: q.text,
        text: q.text,
        options: (q.options || []).map((o) => o.text),
        correctAnswer: (q.options || []).findIndex((o) => o.isCorrect),
        explanation: q.solution?.text || "",
        difficulty: q.difficulty,
        topic: q.topic,
    }));
}

function buildMcqSuccessPayload({
    questions,
    reservation,
    serverCost,
    freeThis,
    gold,
    silver,
    sourceText,
    qualityMeta,
    partial = false,
    requestedQuestions = null,
}) {
    return {
        success: true,
        questions,
        questionCount: questions.length,
        requestedQuestions: requestedQuestions ?? questions.length,
        partial,
        silverCharged: reservation?.serverCost ?? serverCost,
        wallet: {
            gold: reservation?.wallet?.gold ?? gold,
            silver: reservation?.wallet?.silver ?? silver,
        },
        freeSlotsUsedThisRequest: reservation?.freeThisRequest ?? freeThis,
        qualityReport: qualityMeta,
        pipeline: qualityMeta?.pipeline || (qualityMeta ? "predictive-rag-multi-agent" : "legacy-text"),
    };
}

function ensureOnboardingFullQuestionSet(questions, diagParams) {
    return topUpOnboardingDiagnosticToFullCount(questions, diagParams);
}

function logMcqGenerationEvent(userId, wizardForPipeline, payload, meta = {}) {
    const qr = payload?.qualityReport || meta.qualityMeta || {};
    logAiMcqGenerationSafe({
        userId,
        targetExam: wizardForPipeline?.targetExam || meta.targetExam || "",
        subject: wizardForPipeline?.subject || "",
        outputLanguage: wizardForPipeline?.outputLanguage || "English",
        requestedQuestions: payload?.requestedQuestions ?? meta.requestedQuestions ?? 0,
        deliveredQuestions: payload?.questionCount ?? 0,
        silverCharged: payload?.silverCharged ?? meta.serverCost ?? 0,
        goldDeduct: meta.goldDeduct ?? 0,
        freeUsed: payload?.freeSlotsUsedThisRequest ?? meta.freeThis ?? 0,
        partial: Boolean(payload?.partial),
        onboardingDiagnostic: Boolean(meta.isOnboardingDiagnostic),
        generationBatches: qr.totalBatches ?? qr.checkpointBatches ?? qr.batchesCompleted ?? 0,
        pipeline: payload?.pipeline || qr.pipeline || "",
    });
}

async function tryDeliverCheckpointPartial(
    userId,
    requestedQuestions,
    reservation,
    serverCost,
    freeThis,
    gold,
    silver,
    sourceText,
    { touchedThisRequest = false, isOnboardingDiagnostic = false, diagParams = null } = {},
) {
    if (!touchedThisRequest) return null;

    const checkpoint = await loadMcqGenerationCheckpoint(userId);
    if (!isRecoverableCheckpoint(checkpoint)) return null;

    let questions = mapRowsToQuestions(checkpoint.rows.slice(0, requestedQuestions));
    const minRecover = getMinRecoverableQuestionCount(requestedQuestions);
    if (questions.length < minRecover) return null;

    if (isOnboardingDiagnostic) {
        questions = ensureOnboardingFullQuestionSet(questions, diagParams);
    }

    await clearMcqGenerationCheckpoint(userId).catch(() => {});

    const target = isOnboardingDiagnostic
        ? ONBOARDING_DIAGNOSTIC_QUESTION_COUNT
        : requestedQuestions;

    return buildMcqSuccessPayload({
        questions,
        reservation,
        serverCost,
        freeThis,
        gold,
        silver,
        sourceText,
        qualityMeta: {
            partialRecovery: true,
            checkpointBatches: checkpoint.batchIndex + 1,
            checkpointTotalBatches: checkpoint.totalBatches,
            bufferGenerated: checkpoint.rows.length,
            served: questions.length,
            target,
            pipeline: isOnboardingDiagnostic
                ? "onboarding-checkpoint-recovery-with-fallback"
                : "predictive-checkpoint-recovery",
        },
        partial: questions.length < target,
        requestedQuestions: target,
    });
}

function buildCheckpointHooks(userId, requestedQuestions, wizardForPipeline, state) {
    return {
        onBatchComplete: async (progress) => {
            state.checkpointWrittenThisRequest = true;
            await saveMcqGenerationCheckpoint(userId, {
                rows: progress.rows,
                targetCount: requestedQuestions,
                batchIndex: progress.batchIndex,
                totalBatches: progress.totalBatches,
                wizard: wizardForPipeline,
                status: "in_progress",
            }).catch(() => {});
        },
        onBatchError: async (progress) => {
            state.checkpointWrittenThisRequest = true;
            await saveMcqGenerationCheckpoint(userId, {
                rows: progress.rows,
                targetCount: requestedQuestions,
                batchIndex: progress.batchIndex,
                totalBatches: progress.totalBatches,
                wizard: wizardForPipeline,
                status: "failed",
                lastError: progress.error?.message || "batch failed",
            }).catch(() => {});
        },
    };
}

async function reportBullJobProgress(bullJob, payload) {
    if (!bullJob || typeof bullJob.updateProgress !== "function") return;
    try {
        await bullJob.updateProgress(payload);
    } catch (err) {
        console.warn("[AI MCQ job] updateProgress failed:", err?.message || err);
    }
}

async function runOnboardingDiagnosticInWorker(data, checkpointHooks, state, bullJob) {
    const {
        userId,
        requestedQuestions,
        wizardForPipeline,
        examName,
        onboardingTopUp,
        keepQuestionsRaw,
        onboardingDiagParams,
    } = data;

    const diagParams = {
        targetExam: wizardForPipeline?.targetExam || examName,
        outputLanguage: wizardForPipeline?.outputLanguage || "English",
        subject: String(wizardForPipeline?.subject || "").trim() || "General",
    };

    if (onboardingTopUp) {
        const keepQuestions = Array.isArray(keepQuestionsRaw) ? keepQuestionsRaw : [];
        const diagQuestions = await topUpOnboardingDiagnosticQuestions(
            diagParams,
            keepQuestions,
            checkpointHooks,
        );
        return {
            rows: diagQuestionsToRows(diagQuestions),
            qualityMeta: {
                pipeline: "onboarding-diagnostic-top-up",
                served: diagQuestions.length,
                target: requestedQuestions,
                keptCount: keepQuestions.length,
            },
        };
    }

    await reportBullJobProgress(bullJob, {
        percentage: 15,
        batchesCompleted: 0,
        totalBatches: 3,
        phase: "onboarding",
    });

    const diagQuestions = await generateOnboardingDiagnosticQuestions(diagParams, checkpointHooks);

    await reportBullJobProgress(bullJob, {
        percentage: 98,
        batchesCompleted: 3,
        totalBatches: 3,
        phase: "finalizing",
    });

    return {
        rows: diagQuestionsToRows(diagQuestions),
        qualityMeta: {
            pipeline: "onboarding-diagnostic-parallel-full",
            served: diagQuestions.length,
            target: requestedQuestions,
            generationBatches: 3,
        },
    };
}

async function runWizardPipelineInWorker(data, checkpointHooks, state, bullJob) {
    const {
        userId,
        requestedQuestions,
        wizardForPipeline,
    } = data;

    const onJobProgress = async (payload) => {
        await reportBullJobProgress(bullJob, payload);
    };

    // BullMQ jobs are off-HTTP: run all batches in one pipeline pass (no 1+3 phased HTTP chunks).
    let startBatchIndex = 0;
    let initialRows = [];

    const existingCheckpoint = await loadMcqGenerationCheckpoint(userId);
    if (
        existingCheckpoint
        && wizardForPipeline
        && checkpointWizardMatches(existingCheckpoint.wizard, wizardForPipeline)
        && isRecoverableCheckpoint(existingCheckpoint)
    ) {
        startBatchIndex = Math.max(0, Number(existingCheckpoint.batchIndex) + 1);
        initialRows = Array.isArray(existingCheckpoint.rows) ? existingCheckpoint.rows : [];
    }

    const MAX_RESUME_LOOPS = 8;
    for (let attempt = 0; attempt < MAX_RESUME_LOOPS; attempt += 1) {
        const pipeline = await runPredictiveMcqPipeline({
            wizard: { ...wizardForPipeline, questionCount: requestedQuestions },
            targetCount: requestedQuestions,
            userId,
            hooks: {
                ...checkpointHooks,
                fromCheckpoint: initialRows.length > 0,
                onJobProgress,
            },
            pipelineOptions: {
                startBatchIndex,
                maxBatchesThisRun: null,
                initialRows,
                skipFinalize: false,
            },
        });

        if (!pipeline.incomplete) {
            return {
                rows: pipeline.questions,
                qualityMeta: pipeline.qualityReport,
            };
        }

        await saveMcqGenerationCheckpoint(userId, {
            rows: pipeline.rawRows,
            targetCount: requestedQuestions,
            batchIndex: Math.max(0, (pipeline.batchesCompleted ?? 1) - 1),
            totalBatches: pipeline.totalBatches,
            wizard: wizardForPipeline,
            status: "in_progress",
        }).catch(() => {});

        const nextStart = pipeline.batchesCompleted ?? startBatchIndex + 1;
        if (nextStart <= startBatchIndex) {
            break;
        }
        startBatchIndex = nextStart;
        initialRows = Array.isArray(pipeline.rawRows) ? pipeline.rawRows : [];
    }

    throw new Error(
        "MCQ generation did not finish all batches. Try again — your progress may be saved in checkpoint.",
    );
}

/**
 * @param {object} data — serialized job payload from aiMcqController
 * @param {import('bullmq').Job} [bullJob] — BullMQ job for live progress updates
 */
export async function runMcqGenerateJob(data, bullJob = null) {
    const userId = String(data?.userId || "");
    if (!userId) throw new Error("userId is required.");

    await reportBullJobProgress(bullJob, {
        percentage: 0,
        batchesCompleted: 0,
        phase: "started",
    });

    const {
        requestedQuestions,
        isOnboardingDiagnostic = false,
        onboardingTopUp = false,
        keepQuestionsRaw,
        wizardForPipeline,
        examName,
        sourceText,
        targetExam,
        pageRange,
        reservation,
        serverCost = 0,
        freeThis = 0,
        gold = 0,
        silver = 0,
        onboardingDiagParams,
    } = data;

    const state = { checkpointWrittenThisRequest: false };
    const checkpointHooks = buildCheckpointHooks(
        userId,
        requestedQuestions,
        wizardForPipeline,
        state,
    );

    let rows;
    let qualityMeta = null;

    try {
        if (isOnboardingDiagnostic) {
            const result = await runOnboardingDiagnosticInWorker(
                data,
                checkpointHooks,
                state,
                bullJob,
            );
            rows = result.rows;
            qualityMeta = result.qualityMeta;
        } else if (wizardForPipeline && typeof wizardForPipeline === "object" && examName) {
            const result = await runWizardPipelineInWorker(data, checkpointHooks, state, bullJob);
            rows = result.rows;
            qualityMeta = result.qualityMeta;
        } else {
            rows = await generateMcqsFromText({
                text: sourceText,
                requestedQuestions,
                targetExam: examName || String(targetExam || "").slice(0, 120),
                pageRange: String(pageRange || "AI-wizard").slice(0, 80),
            });
        }
    } catch (err) {
        const partialPayload = await tryDeliverCheckpointPartial(
            userId,
            requestedQuestions,
            reservation,
            serverCost,
            freeThis,
            gold,
            silver,
            sourceText,
            {
                touchedThisRequest: state.checkpointWrittenThisRequest,
                isOnboardingDiagnostic,
                diagParams: onboardingDiagParams,
            },
        );

        if (partialPayload) {
            if (reservation) {
                cacheWallet(userId, {
                    goldBalance: reservation?.wallet?.gold,
                    silverBalance: reservation?.wallet?.silver,
                }).catch(() => {});
            }
            logMcqGenerationEvent(userId, wizardForPipeline, partialPayload, {
                requestedQuestions,
                serverCost,
                freeThis,
                goldDeduct: reservation?.goldDeduct ?? 0,
                isOnboardingDiagnostic,
                qualityMeta: partialPayload.qualityReport,
            });
            return partialPayload;
        }

        if (reservation) {
            await refundAiMcqGeneration(
                userId,
                reservation?.silverDeduct ?? reservation?.serverCost ?? serverCost,
                reservation?.freeThisRequest ?? freeThis,
                reservation?.goldDeduct ?? 0,
            ).catch(() => {});
        }

        if (isOnboardingDiagnostic) {
            const fallbackQs = buildOnboardingFallbackQuestions(onboardingDiagParams);
            rows = diagQuestionsToRows(fallbackQs);
            qualityMeta = {
                pipeline: "onboarding-diagnostic-fallback",
                served: rows.length,
                target: requestedQuestions,
                aiError: String(err?.message || err).slice(0, 200),
            };
        } else {
            throw err;
        }
    }

    if (!Array.isArray(rows) || rows.length === 0) {
        const partialPayload = await tryDeliverCheckpointPartial(
            userId,
            requestedQuestions,
            reservation,
            serverCost,
            freeThis,
            gold,
            silver,
            sourceText,
            {
                touchedThisRequest: state.checkpointWrittenThisRequest,
                isOnboardingDiagnostic,
                diagParams: onboardingDiagParams,
            },
        );
        if (partialPayload) {
            if (reservation) {
                cacheWallet(userId, {
                    goldBalance: reservation?.wallet?.gold,
                    silverBalance: reservation?.wallet?.silver,
                }).catch(() => {});
            }
            logMcqGenerationEvent(userId, wizardForPipeline, partialPayload, {
                requestedQuestions,
                serverCost,
                freeThis,
                goldDeduct: reservation?.goldDeduct ?? 0,
                isOnboardingDiagnostic,
                qualityMeta: partialPayload.qualityReport,
            });
            return partialPayload;
        }

        if (reservation) {
            await refundAiMcqGeneration(
                userId,
                reservation?.silverDeduct ?? reservation?.serverCost ?? serverCost,
                reservation?.freeThisRequest ?? freeThis,
                reservation?.goldDeduct ?? 0,
            ).catch(() => {});
        }
        throw new Error("AI returned no questions.");
    }

    let questions = mapRowsToQuestions(rows);
    if (isOnboardingDiagnostic) {
        questions = ensureOnboardingFullQuestionSet(questions, onboardingDiagParams);
    }

    if (questions.length === 0) {
        throw new Error("Could not parse valid MCQs from AI output.");
    }

    await clearMcqGenerationCheckpoint(userId).catch(() => {});

    if (reservation) {
        cacheWallet(userId, {
            goldBalance: reservation?.wallet?.gold,
            silverBalance: reservation?.wallet?.silver,
        }).catch(() => {});
    }

    const isPartial = isOnboardingDiagnostic
        ? questions.length < ONBOARDING_DIAGNOSTIC_QUESTION_COUNT
        : questions.length < requestedQuestions;

    const successPayload = buildMcqSuccessPayload({
        questions,
        reservation,
        serverCost,
        freeThis,
        gold,
        silver,
        sourceText,
        qualityMeta: isOnboardingDiagnostic && !isPartial
            ? {
                ...qualityMeta,
                onboardingFallbackTopUp: true,
                served: questions.length,
                target: ONBOARDING_DIAGNOSTIC_QUESTION_COUNT,
            }
            : qualityMeta,
        partial: isPartial,
        requestedQuestions: isOnboardingDiagnostic
            ? ONBOARDING_DIAGNOSTIC_QUESTION_COUNT
            : requestedQuestions,
    });

    logMcqGenerationEvent(userId, wizardForPipeline, successPayload, {
        requestedQuestions,
        serverCost,
        freeThis,
        goldDeduct: reservation?.goldDeduct ?? 0,
        isOnboardingDiagnostic,
        qualityMeta,
    });

    await reportBullJobProgress(bullJob, {
        percentage: 100,
        phase: "complete",
    });

    return successPayload;
}
