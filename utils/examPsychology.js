/**
 * Shared exam psychology metrics (used by resultController + examController).
 * Keeps intelligence.psychology consistent across submit paths.
 */

export function computeExamPsychology(detailedResults, timeTakenSeconds, accuracyPct) {
    let burstCount = 0;
    let streak = 0;
    let panicIndex = 0;

    for (const ans of detailedResults || []) {
        const timeSpent = Math.max(ans.timeTaken || 0, 1);
        const answered = !!(ans.selectedOptionId || ans.selectedText);

        if (answered) {
            if (!ans.isCorrect && timeSpent < 5) panicIndex++;
            if (timeSpent < 2) {
                streak++;
                if (streak > 4) burstCount++;
            } else {
                streak = 0;
            }
        } else {
            streak = 0;
        }
    }

    const qCount = Math.max((detailedResults || []).length, 1);
    const accuracy = Number(accuracyPct) || 0;
    const integrityStatus = burstCount > 5 ? "SUSPICIOUS" : "VERIFIED";

    return {
        psychology: {
            confidenceScore: accuracy - burstCount * 2,
            panicIndex,
            focusScore: Math.min(
                100,
                Math.max(0, 100 - Math.abs(30 - timeTakenSeconds / qCount) * 2),
            ),
        },
        cognitive: {
            staminaScore: Math.max(0, 100 - timeTakenSeconds / (qCount * 2)),
        },
        burstCount,
        integrityStatus,
    };
}
