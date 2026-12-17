/**
 * Onboarding diagnostic — background job processor (BullMQ worker).
 */
import {
    createOnboardingDiagnosticBank,
    generateOnboardingDiagnosticQuestions,
} from "./onboardingDiagnosticService.js";

/**
 * @param {{ userId: string, targetExam: string, outputLanguage: string }} data
 */
export async function runDiagnosticGenerateJob(data) {
    const userId = String(data?.userId || "");
    const targetExam = String(data?.targetExam || "").trim();
    const outputLanguage =
        String(data?.outputLanguage || "English").trim() || "English";

    if (!userId) throw new Error("userId is required.");
    if (!targetExam) throw new Error("targetExam is required.");

    const questions = await generateOnboardingDiagnosticQuestions({
        targetExam,
        outputLanguage,
    });

    const bankMeta = await createOnboardingDiagnosticBank(userId, {
        targetExam,
        outputLanguage,
        questions,
    });

    return {
        success: true,
        data: bankMeta,
    };
}
