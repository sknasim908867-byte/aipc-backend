/**
 * Fire-and-forget hooks — sync Study Journey from existing exam/practice flows.
 * Does NOT change exam/result behaviour; only records parallel progress.
 */
import { recordMcqActivity } from "./studyJourneyService.js";
import { creditDuelProgress } from "./studyJourneyDuelService.js";
import { getStudyJourneyConfig } from "./studyJourneyConfigService.js";
import { maybeNotifyFriendBeat } from "./studyJourneyPushService.js";

/**
 * Called after a graded exam/mock/practice submission is saved.
 */
export function syncStudyJourneyFromExamSubmit(userId, { correct = 0, wrong = 0, minutes = 0 } = {}) {
    if (!userId) return;
    const c = Math.max(0, Number(correct) || 0);
    const w = Math.max(0, Number(wrong) || 0);
    const m = Math.max(0, Number(minutes) || 0);
    if (c + w <= 0) return;

    setImmediate(async () => {
        try {
            const config = await getStudyJourneyConfig();
            if (!config.enabled) return;
            await recordMcqActivity(userId, { correct: c, wrong: w, minutes: m });
            await creditDuelProgress(userId, c + w);
            await maybeNotifyFriendBeat(userId);
        } catch (e) {
            console.warn("[StudyJourney] exam sync failed:", e?.message || e);
        }
    });
}

/**
 * Single MCQ from feed cards / analytics (1 correct or 1 wrong).
 */
export function syncStudyJourneyFromSingleMcq(userId, isCorrect) {
    if (!userId) return;
    setImmediate(async () => {
        try {
            const config = await getStudyJourneyConfig();
            if (!config.enabled) return;
            await recordMcqActivity(userId, {
                correct: isCorrect ? 1 : 0,
                wrong: isCorrect ? 0 : 1,
                minutes: 1,
            });
            await creditDuelProgress(userId, 1);
        } catch (e) {
            console.warn("[StudyJourney] single MCQ sync failed:", e?.message || e);
        }
    });
}
