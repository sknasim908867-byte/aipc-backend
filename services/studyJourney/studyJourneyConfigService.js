import StudyJourneyConfig from "../../models/StudyJourneyConfig.js";
import StudyJourneyEvent from "../../models/StudyJourneyEvent.js";
import { DEFAULT_CONFIG } from "./studyJourneyUtils.js";

let cachedConfig = null;
let cacheTs = 0;
const CACHE_MS = 30_000;

export async function getStudyJourneyConfig(force = false) {
    const now = Date.now();
    if (!force && cachedConfig && now - cacheTs < CACHE_MS) return cachedConfig;

    let doc = await StudyJourneyConfig.findOne().lean();
    if (!doc) {
        doc = (await StudyJourneyConfig.create({})).toObject();
    }

    cachedConfig = {
        ...DEFAULT_CONFIG,
        ...doc,
        features: { ...DEFAULT_CONFIG.features, ...(doc.features || {}) },
        ads: { ...DEFAULT_CONFIG.ads, ...(doc.ads || {}) },
        bandThresholds: { ...DEFAULT_CONFIG.bandThresholds, ...(doc.bandThresholds || {}) },
        dailyGoals: { ...DEFAULT_CONFIG.dailyGoals, ...(doc.dailyGoals || {}) },
        lootBox: { ...DEFAULT_CONFIG.lootBox, ...(doc.lootBox || {}) },
        spinWheel: { ...DEFAULT_CONFIG.spinWheel, ...(doc.spinWheel || {}) },
        examBoost: { ...DEFAULT_CONFIG.examBoost, ...(doc.examBoost || {}) },
        hourlySprint: { ...DEFAULT_CONFIG.hourlySprint, ...(doc.hourlySprint || {}) },
        squadBattles: { ...DEFAULT_CONFIG.squadBattles, ...(doc.squadBattles || {}) },
        ghostRival: { ...DEFAULT_CONFIG.ghostRival, ...(doc.ghostRival || {}) },
        timetableWizard: { ...DEFAULT_CONFIG.timetableWizard, ...(doc.timetableWizard || {}) },
        engagementPromos: Array.isArray(doc.engagementPromos) && doc.engagementPromos.length
            ? doc.engagementPromos
            : DEFAULT_CONFIG.engagementPromos,
    };
    cacheTs = now;
    return cachedConfig;
}

export function invalidateStudyJourneyConfigCache() {
    cachedConfig = null;
    cacheTs = 0;
}

const AD_CONTENT_RATINGS = new Set(['G', 'PG', 'T', 'MA']);

function sanitizeAdsUpdates(ads) {
    if (!ads || typeof ads !== 'object') return null;
    const out = {};
    const boolKeys = [
        'bannerEnabled',
        'rewardedLootEnabled',
        'rewardedSpinEnabled',
        'rewardedExamBoostEnabled',
        'interstitialEnabled',
        'allowGamingAndMatureTags',
        'matureAdsConsentRequired',
    ];
    for (const k of boolKeys) {
        if (typeof ads[k] === 'boolean') out[k] = ads[k];
    }
    if (AD_CONTENT_RATINGS.has(String(ads.maxAdContentRating || '').toUpperCase())) {
        out.maxAdContentRating = String(ads.maxAdContentRating).toUpperCase();
    }
    if (Number.isFinite(Number(ads.interstitialEveryNNavigations))) {
        out.interstitialEveryNNavigations = Math.min(
            20,
            Math.max(1, Math.floor(Number(ads.interstitialEveryNNavigations)))
        );
    }
    if (typeof ads.monetizationNotice === 'string') {
        out.monetizationNotice = ads.monetizationNotice.slice(0, 500);
    }
    if (typeof ads.googlePolicyNote === 'string') {
        out.googlePolicyNote = ads.googlePolicyNote.slice(0, 800);
    }
    return Object.keys(out).length ? out : null;
}

export async function logStudyJourneyEvent(userId, eventType, meta = {}) {
    try {
        await StudyJourneyEvent.create({
            userId: userId || null,
            eventType: String(eventType).slice(0, 64),
            examSlug: meta.examSlug || "",
            skillBand: meta.skillBand || "",
            meta: meta.payload || meta,
        });
    } catch (e) {
        console.warn("[StudyJourney] event log failed:", e?.message || e);
    }
}

export async function updateStudyJourneyConfig(updates, adminId) {
    const allowed = {};
    if (typeof updates.enabled === 'boolean') allowed.enabled = updates.enabled;
    if (typeof updates.maintenanceMessage === 'string') allowed.maintenanceMessage = updates.maintenanceMessage.slice(0, 500);
    if (updates.features && typeof updates.features === 'object') allowed.features = updates.features;
    const adsPatch = sanitizeAdsUpdates(updates.ads);
    if (adsPatch) {
        for (const [k, v] of Object.entries(adsPatch)) {
            allowed[`ads.${k}`] = v;
        }
    }
    if (updates.bandThresholds && typeof updates.bandThresholds === 'object') allowed.bandThresholds = updates.bandThresholds;
    if (updates.dailyGoals && typeof updates.dailyGoals === 'object') allowed.dailyGoals = updates.dailyGoals;
    if (updates.lootBox && typeof updates.lootBox === 'object') allowed.lootBox = updates.lootBox;
    if (updates.spinWheel && typeof updates.spinWheel === 'object') allowed.spinWheel = updates.spinWheel;
    if (updates.hourlySprint && typeof updates.hourlySprint === 'object') allowed.hourlySprint = updates.hourlySprint;
    if (updates.squadBattles && typeof updates.squadBattles === 'object') allowed.squadBattles = updates.squadBattles;
    if (updates.ghostRival && typeof updates.ghostRival === 'object') allowed.ghostRival = updates.ghostRival;
    if (updates.timetableWizard && typeof updates.timetableWizard === 'object') allowed.timetableWizard = updates.timetableWizard;
    if (Number.isFinite(Number(updates.duelDurationHours))) allowed.duelDurationHours = Number(updates.duelDurationHours);
    if (Number.isFinite(Number(updates.dataRetentionDays))) allowed.dataRetentionDays = Number(updates.dataRetentionDays);

    if (Array.isArray(updates.engagementPromos)) {
        allowed.engagementPromos = updates.engagementPromos
            .slice(0, 12)
            .map((p) => ({
                id: String(p?.id || '').slice(0, 64) || `promo_${Date.now()}`,
                enabled: p?.enabled !== false,
                title: String(p?.title || '').slice(0, 80),
                message: String(p?.message || p?.body || '').slice(0, 220),
                imageUrl: String(p?.imageUrl || '').slice(0, 512),
                joinRoute: String(p?.joinRoute || p?.route || '/study-journey').slice(0, 120),
                joinLabel: String(p?.joinLabel || p?.actionLabel || 'Join Now').slice(0, 32),
                badge: String(p?.badge || 'NEW').slice(0, 16),
                timerKind: String(p?.timerKind || 'hour_ist').slice(0, 32),
                endsAt: p?.endsAt ? String(p.endsAt).slice(0, 64) : undefined,
            }))
            .filter((p) => p.title && p.message);
    }

    const payload = { ...allowed, updatedBy: adminId };
    await StudyJourneyConfig.findOneAndUpdate(
        {},
        { $set: payload },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    invalidateStudyJourneyConfigCache();
    await logStudyJourneyEvent(adminId, "admin_config_update", { payload: allowed });
    return getStudyJourneyConfig(true);
}
