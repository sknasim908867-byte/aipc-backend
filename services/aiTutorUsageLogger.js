import AiTutorUsageLog from '../models/AiTutorUsageLog.js';

/**
 * Rough token estimate when provider omits usage (≈ 4 chars/token).
 */
function estimateTokensFromChars(promptLen, completionLen) {
    const p = Math.max(0, Math.ceil((promptLen || 0) / 4));
    const c = Math.max(0, Math.ceil((completionLen || 0) / 4));
    return { promptTokens: p, completionTokens: c, totalTokens: p + c };
}

/**
 * Non-blocking log for admin analytics. Never throws to callers.
 */
export function logAiTutorUsageSafe({
    provider,
    userId,
    usage,
    latencyMs,
    promptLen,
    completionLen,
    keySlot,
    model,
}) {
    let promptTokens = usage?.promptTokens ?? usage?.prompt_tokens ?? null;
    let completionTokens = usage?.completionTokens ?? usage?.completion_tokens ?? null;
    let totalTokens = usage?.totalTokens ?? usage?.total_tokens ?? null;
    let estimated = false;

    if (
        promptTokens == null &&
        completionTokens == null &&
        (totalTokens == null || totalTokens === 0)
    ) {
        const est = estimateTokensFromChars(promptLen, completionLen);
        promptTokens = est.promptTokens;
        completionTokens = est.completionTokens;
        totalTokens = est.totalTokens;
        estimated = true;
    } else if (totalTokens == null && promptTokens != null && completionTokens != null) {
        totalTokens = promptTokens + completionTokens;
    }

    let slot = keySlot != null ? Number(keySlot) : null;
    if (slot != null && (!Number.isFinite(slot) || slot < 1)) slot = null;

    setImmediate(() => {
        AiTutorUsageLog.create({
            provider: String(provider || 'unknown').slice(0, 64),
            keySlot: slot,
            model: String(model || '').trim().slice(0, 120),
            userId: userId || null,
            promptTokens,
            completionTokens,
            totalTokens,
            estimated,
            latencyMs: latencyMs != null ? Math.round(latencyMs) : null,
        }).catch(() => {});
    });
}
