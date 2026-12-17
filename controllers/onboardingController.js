/**
 * Onboarding diagnostic — free 13-question first test after profile setup.
 */
import User from '../models/userModel.js';
import {
  createOnboardingDiagnosticBank,
  generateOnboardingDiagnosticQuestions,
} from '../services/onboardingDiagnosticService.js';
import { ONBOARDING_DIAGNOSTIC_QUESTION_COUNT } from '../constants/onboardingDiagnostic.js';
import { healLegacyOnboardingDiagnostic } from '../services/onboardingLegacyHeal.js';
import {
  AI_JOB_NAMES,
  enqueueAiJob,
  isAiJobQueueEnabled,
} from '../queues/aiJobQueue.js';

export async function getOnboardingDiagnosticStatus(req, res) {
  try {
    const user = await User.findById(req.user.id)
      .select(
        'hasCompletedOnboardingDiagnostic targetExams targetExam preferredLanguage appLanguage onboardingDiagnosticBankId onboardingDiagnosticResultId feedXp',
      )
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const legacyComplete = await healLegacyOnboardingDiagnostic(req.user.id, user);
    const completed = legacyComplete || user.hasCompletedOnboardingDiagnostic === true;

    const targetExam =
      (Array.isArray(user.targetExams) && user.targetExams[0]) ||
      user.targetExam ||
      '';

    return res.json({
      success: true,
      data: {
        required: !completed,
        completed,
        targetExam,
        outputLanguage: user.preferredLanguage || 'English',
        appLanguage: user.appLanguage || 'en',
        bankId: user.onboardingDiagnosticBankId ? String(user.onboardingDiagnosticBankId) : null,
        resultId: user.onboardingDiagnosticResultId
          ? String(user.onboardingDiagnosticResultId)
          : null,
        questionCount: ONBOARDING_DIAGNOSTIC_QUESTION_COUNT,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
  }
}

export async function generateOnboardingDiagnostic(req, res) {
  try {
    const user = await User.findById(req.user.id)
      .select(
        'hasCompletedOnboardingDiagnostic targetExams targetExam preferredLanguage appLanguage onboardingDiagnosticBankId isProfileComplete',
      )
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    if (!user.isProfileComplete) {
      return res.status(400).json({ success: false, message: 'Complete your profile first.' });
    }

    if (user.hasCompletedOnboardingDiagnostic) {
      return res.status(400).json({
        success: false,
        message: 'Onboarding diagnostic already completed.',
        completed: true,
      });
    }

    if (user.onboardingDiagnosticBankId) {
      const bankId = String(user.onboardingDiagnosticBankId);
      return res.json({
        success: true,
        alreadyGenerated: true,
        data: {
          bankId,
          targetExam:
            (Array.isArray(user.targetExams) && user.targetExams[0]) ||
            user.targetExam ||
            '',
          outputLanguage: user.preferredLanguage || 'English',
          questionCount: ONBOARDING_DIAGNOSTIC_QUESTION_COUNT,
        },
      });
    }

    const targetExam =
      String(req.body?.targetExam || '').trim() ||
      (Array.isArray(user.targetExams) && user.targetExams[0]) ||
      user.targetExam ||
      '';

    if (!targetExam) {
      return res.status(400).json({ success: false, message: 'Target exam is required.' });
    }

    const outputLanguage =
      String(req.body?.outputLanguage || user.preferredLanguage || 'English').trim() || 'English';

    if (isAiJobQueueEnabled()) {
      try {
        const job = await enqueueAiJob(AI_JOB_NAMES.DIAGNOSTIC, {
          userId: String(req.user.id),
          targetExam,
          outputLanguage,
        });

        return res.status(202).json({
          success: true,
          accepted: true,
          jobId: String(job.id),
          status: 'queued',
          pollUrl: `/api/v1/ai/status/${job.id}`,
        });
      } catch (queueErr) {
        console.warn('[onboarding] Queue enqueue failed — falling back to sync:', queueErr?.message || queueErr);
      }
    }

    const questions = await generateOnboardingDiagnosticQuestions({
      targetExam,
      outputLanguage,
    });

    const bankMeta = await createOnboardingDiagnosticBank(req.user.id, {
      targetExam,
      outputLanguage,
      questions,
    });

    return res.json({
      success: true,
      data: bankMeta,
    });
  } catch (err) {
    const msg = err?.message || 'Generation failed.';
    const busy = /busy|rate|503|502/i.test(msg);
    return res.status(busy ? 503 : 500).json({ success: false, message: msg });
  }
}

/** Optional welcome test bypass — user may go straight to dashboard. */
export async function skipOnboardingDiagnostic(req, res) {
  try {
    const user = await User.findById(req.user.id)
      .select('isProfileComplete hasCompletedOnboardingDiagnostic')
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    if (!user.isProfileComplete) {
      return res.status(400).json({ success: false, message: 'Complete your profile first.' });
    }

    if (user.hasCompletedOnboardingDiagnostic) {
      return res.json({
        success: true,
        skipped: true,
        alreadyCompleted: true,
        data: { hasCompletedOnboardingDiagnostic: true },
      });
    }

    await User.updateOne(
      { _id: req.user.id },
      { $set: { hasCompletedOnboardingDiagnostic: true } },
    );

    return res.json({
      success: true,
      skipped: true,
      data: { hasCompletedOnboardingDiagnostic: true },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
  }
}
