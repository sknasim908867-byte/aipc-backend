/**
 * Skip onboarding diagnostic for existing users who already used the app.
 */
import User from '../models/userModel.js';
import Result from '../models/resultModel.js';
import QuestionBank from '../models/QuestionBank.js';

/** Accounts older than this with complete profile → legacy (skip welcome test). */
const LEGACY_ACCOUNT_AGE_MS = 3 * 24 * 60 * 60 * 1000;

async function loadUserForHeal(userId, userLean) {
  if (
    userLean &&
    userLean.feedXp !== undefined &&
    userLean.createdAt !== undefined &&
    userLean.isProfileComplete !== undefined
  ) {
    return userLean;
  }
  return User.findById(userId)
    .select(
      'hasCompletedOnboardingDiagnostic feedXp feedStreak isProfileComplete onboardingDiagnosticResultId onboardingDiagnosticBankId createdAt',
    )
    .lean();
}

/**
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @param {object} [userLean] Optional preloaded user fields
 * @returns {Promise<boolean>} true if diagnostic is complete / skipped
 */
export async function healLegacyOnboardingDiagnostic(userId, userLean) {
  const uid = String(userId);
  const user = await loadUserForHeal(uid, userLean);

  if (!user) return false;
  if (user.hasCompletedOnboardingDiagnostic === true) return true;
  if (user.onboardingDiagnosticResultId) {
    await User.updateOne({ _id: uid }, { $set: { hasCompletedOnboardingDiagnostic: true } });
    return true;
  }

  // New users still on profile onboarding cannot have legacy diagnostic data — skip
  // expensive Result/QuestionBank exists scans (verify-session + /auth/sync hot paths).
  if (user.isProfileComplete !== true) {
    return false;
  }

  const sid = uid;
  const feedXp = Number(user.feedXp) || 0;
  const feedStreak = Number(user.feedStreak) || 0;

  if (feedXp > 0 || feedStreak > 0) {
    await User.updateOne({ _id: uid }, { $set: { hasCompletedOnboardingDiagnostic: true } });
    return true;
  }

  const [hasResult, hasBank] = await Promise.all([
    Result.exists({ studentId: sid }),
    QuestionBank.exists({ createdBy: uid }),
  ]);

  if (hasResult || hasBank || feedXp > 0 || feedStreak > 0) {
    await User.updateOne({ _id: uid }, { $set: { hasCompletedOnboardingDiagnostic: true } });
    return true;
  }

  // Existing users who completed profile before the welcome-test funnel shipped.
  if (
    user.isProfileComplete === true &&
    !user.onboardingDiagnosticBankId &&
    user.createdAt
  ) {
    const ageMs = Date.now() - new Date(user.createdAt).getTime();
    if (ageMs >= LEGACY_ACCOUNT_AGE_MS) {
      await User.updateOne({ _id: uid }, { $set: { hasCompletedOnboardingDiagnostic: true } });
      return true;
    }
  }

  return false;
}

/**
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @param {object} [userLean]
 * @returns {Promise<boolean>}
 */
export async function clientOnboardingDiagnosticComplete(userId, userLean) {
  const healed = await healLegacyOnboardingDiagnostic(userId, userLean);
  if (healed) return true;
  const user = userLean || (await User.findById(userId).select('hasCompletedOnboardingDiagnostic').lean());
  return user?.hasCompletedOnboardingDiagnostic === true;
}
