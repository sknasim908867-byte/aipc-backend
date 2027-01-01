/**
 * Admin-controlled automation toggles + message templates for cron pushes.
 */

import NotificationAutomation from "../models/NotificationAutomation.js";

let cached = null;
let cacheTs = 0;
const CACHE_MS = 15_000;

export async function getNotificationAutomationConfig(force = false) {
    const now = Date.now();
    if (!force && cached && now - cacheTs < CACHE_MS) return cached;

    let doc = await NotificationAutomation.findOne({ singletonKey: "default" }).lean();
    if (!doc) {
        doc = (await NotificationAutomation.create({ singletonKey: "default" })).toObject();
    }

    cached = doc;
    cacheTs = now;
    return doc;
}

export function invalidateNotificationAutomationCache() {
    cached = null;
    cacheTs = 0;
}

export async function updateNotificationAutomationConfig(updates = {}) {
    const allowed = {};
    const keys = [
        "inactivity",
        "dailyReward",
        "goldLoot",
        "competitorSuggest",
        "studyJourneyHourly",
        "studyJourneyMorning",
        "studyJourneyRescue",
        "studyJourneySmartFocus",
        "examCountdownReminder",
        "dailyExamPersonalized",
        "placementNudges",
    ];

    for (const key of keys) {
        if (!updates[key] || typeof updates[key] !== "object") continue;
        const patch = {};
        if (typeof updates[key].enabled === "boolean") patch.enabled = updates[key].enabled;
        if (typeof updates[key].title === "string") patch.title = updates[key].title.slice(0, 128);
        if (typeof updates[key].body === "string") patch.body = updates[key].body.slice(0, 500);
        if (Object.keys(patch).length) allowed[key] = patch;
    }

    const set = {};
    for (const [k, v] of Object.entries(allowed)) {
        for (const [field, val] of Object.entries(v)) {
            set[`${k}.${field}`] = val;
        }
    }

    if (!Object.keys(set).length) {
        return getNotificationAutomationConfig(true);
    }

    const doc = await NotificationAutomation.findOneAndUpdate(
        { singletonKey: "default" },
        { $set: set },
        { upsert: true, new: true },
    ).lean();

    invalidateNotificationAutomationCache();
    return doc;
}

export async function isAutomationEnabled(key) {
    const cfg = await getNotificationAutomationConfig();
    const item = cfg?.[key];
    if (!item || typeof item !== "object") return true;
    return item.enabled !== false;
}

/** Replace `{name}` placeholder in automation templates. */
export function renderAutomationText(template, vars = {}) {
    return String(template || "").replace(/\{(\w+)\}/g, (_, k) => {
        const v = vars[k];
        return v != null ? String(v) : "";
    });
}
