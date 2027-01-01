/** IST date key YYYY-MM-DD */
export function todayIST() {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().slice(0, 10);
}

/** Yesterday's date key in IST */
export function yesterdayIST() {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000 - 86400000);
    return ist.toISOString().slice(0, 10);
}

/** Current hour bucket in IST — e.g. 2026-05-21_h14 */
export function currentHourKeyIST() {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    const date = ist.toISOString().slice(0, 10);
    const hour = ist.getUTCHours();
    return `${date}_h${String(hour).padStart(2, "0")}`;
}

/** Minutes remaining in current IST hour */
export function minutesLeftInHourIST() {
    const now = new Date();
    const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
    const ist = new Date(istMs);
    const mins = ist.getUTCMinutes();
    const secs = ist.getUTCSeconds();
    return Math.max(0, 60 - mins - (secs > 0 ? 1 : 0));
}

export const TIMETABLE_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

export const TIMETABLE_DAY_LABELS = {
    mon: "Mon",
    tue: "Tue",
    wed: "Wed",
    thu: "Thu",
    fri: "Fri",
    sat: "Sat",
    sun: "Sun",
};

/** Current weekday key in IST (mon–sun) */
export function todayDayKeyIST() {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const dow = ist.getUTCDay();
    const map = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    return map[dow] || "mon";
}

/** Current time in IST as HH:mm */
export function currentTimeHHmmIST() {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    return `${String(ist.getUTCHours()).padStart(2, "0")}:${String(ist.getUTCMinutes()).padStart(2, "0")}`;
}

/** Minutes since midnight IST */
export function currentMinutesIST() {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

export function parseHHmmToMinutes(hhmm) {
    const [h, m] = String(hhmm || "00:00").split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
}

/** True if now is inside subject block (startTime + minutes) */
export function isActiveStudySlot(subject) {
    if (!subject?.startTime || !/^\d{2}:\d{2}$/.test(subject.startTime)) return false;
    const start = parseHHmmToMinutes(subject.startTime);
    const end = start + Math.max(15, Number(subject.minutes) || 60);
    const now = currentMinutesIST();
    return now >= start && now < end;
}

export function minutesUntilSlotEnd(subject) {
    if (!subject?.startTime) return null;
    const end = parseHHmmToMinutes(subject.startTime) + Math.max(15, Number(subject.minutes) || 60);
    return Math.max(0, end - currentMinutesIST());
}

export function examSlugFromTargetExams(targetExams = []) {
    const raw = (targetExams || []).find(Boolean) || "general";
    return String(raw)
        .replace(/^others:\s*/i, "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "")
        .slice(0, 48) || "general";
}

export function bandFromScore(score, thresholds = {}) {
    const s = Number(score) || 0;
    const starter = thresholds.starter ?? 35;
    const builder = thresholds.builder ?? 55;
    const rising = thresholds.rising ?? 75;
    if (s >= rising) return "elite";
    if (s >= builder) return "rising";
    if (s >= starter) return "builder";
    return "starter";
}

export function bandLabel(band) {
    return {
        starter: "Starter League",
        builder: "Builder League",
        rising: "Rising League",
        elite: "Elite League",
    }[band] || "Starter League";
}

export function weekNumberKey(date = new Date()) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + 4 - (d.getDay() || 7));
    const yearStart = new Date(d.getFullYear(), 0, 1);
    const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
    return `${d.getFullYear()}_w${week}`;
}

export function randomInt(min, max) {
    const lo = Math.floor(Number(min));
    const hi = Math.floor(Number(max));
    if (hi <= lo) return lo;
    return lo + Math.floor(Math.random() * (hi - lo + 1));
}

export const DEFAULT_CONFIG = {
    enabled: true,
    features: {
        dailyGoals: true,
        friendDuels: true,
        leagueBoard: true,
        lootBox: true,
        spinWheel: true,
        liveCohortCount: true,
        friendBeatAlerts: true,
        progressShare: true,
        rescuePush: true,
        ghostRival: true,
        hourlySprint: true,
        squadBattles: true,
        timetableWizard: true,
        engagementPromos: true,
    },
    ads: {
        bannerEnabled: false,
        rewardedLootEnabled: true,
        rewardedSpinEnabled: true,
        rewardedExamBoostEnabled: true,
        interstitialEnabled: true,
        interstitialEveryNNavigations: 5,
        maxAdContentRating: 'MA',
        allowGamingAndMatureTags: true,
        matureAdsConsentRequired: true,
        monetizationNotice:
            'All features work without paying. Watch optional videos for extra MCQ, gifts & spin — occasional short ad when you open League, Timetable, etc.',
        googlePolicyNote:
            'Ads may include gaming (17+) and mature (18+) content per Google AdMob. Personalized ads follow Google policies. Revoke anytime in device ad settings.',
    },
    bandThresholds: { starter: 35, builder: 55, rising: 75 },
    dailyGoals: { minMcq: 20, targetMcq: 50, topperMcq: 80 },
    lootBox: { mcqRequired: 10, minSilver: 5, maxSilver: 50 },
    spinWheel: { spinsPerDay: 1, minSilver: 3, maxSilver: 30 },
    examBoost: { mcqBonus: 5 },
    duelDurationHours: 24,
    hourlySprint: { targetMcq: 12, topRewardSilver: 15 },
    squadBattles: { maxMembers: 4, battleHours: 24, targetMcqPerMember: 25, winSilverPerMember: 12 },
    ghostRival: { fallbackMcq: 18 },
    timetableWizard: { maxSubjectsPerDay: 5, minutesPerMcq: 2, editSilverCost: 5, freeEdits: 1 },
    dataRetentionDays: 90,
    maintenanceMessage: "",
    engagementPromos: [],
};
