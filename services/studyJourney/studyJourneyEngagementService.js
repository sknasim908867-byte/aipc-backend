import { minutesLeftInHourIST, todayIST } from "./studyJourneyUtils.js";
import { getStudyJourneyConfig } from "./studyJourneyConfigService.js";
import { collectFcmTokensFromLeanUser } from "../pushNotification.js";
import { sendAIPCNotification } from "../retentionEngine.js";
import { canSendAutomatedPush, markAutomatedPushSent } from "../notificationCoordinator.js";
import User from "../../models/userModel.js";

const DEFAULT_PROMOS = [
    {
        id: "hourly_sprint",
        enabled: true,
        imageUrl: "https://images.unsplash.com/photo-1522202176988-66273c2fd55f?auto=format&fit=crop&w=900&q=80&fm=webp",
        title: "Hourly Sprint is LIVE",
        message: "12+ MCQ this hour — rank #1 wins Silver bonus in Study Arena.",
        joinRoute: "/study-journey/arena",
        joinLabel: "Join Sprint",
        badge: "LIVE",
        timerKind: "hour_ist",
    },
    {
        id: "daily_goal",
        enabled: true,
        imageUrl: "https://images.unsplash.com/photo-1503676260728-1c00da094a0b?auto=format&fit=crop&w=900&q=80&fm=webp",
        title: "Today's Study Goal",
        message: "Complete your daily MCQ target before midnight IST — loot unlocks.",
        joinRoute: "/study-journey",
        joinLabel: "Join Now",
        badge: "TODAY",
        timerKind: "day_ist",
    },
    {
        id: "friend_duel",
        enabled: true,
        imageUrl: "https://images.unsplash.com/photo-1529156069898-49953e39b3ac?auto=format&fit=crop&w=900&q=80&fm=webp",
        title: "Friend Duel Window",
        message: "Challenge a friend — most MCQ in 24 hours wins bragging rights.",
        joinRoute: "/study-journey/duels",
        joinLabel: "Join Duel",
        badge: "VS",
        timerKind: "duel_24h",
    },
];

function endOfDayIST() {
    const now = new Date();
    const istMs = now.getTime() + 5.5 * 3600000;
    const ist = new Date(istMs);
    const endIst = Date.UTC(
        ist.getUTCFullYear(),
        ist.getUTCMonth(),
        ist.getUTCDate() + 1,
        0, 0, 0, 0
    );
    return new Date(endIst - 5.5 * 3600000);
}

function resolveEndsAt(promo) {
    if (promo.endsAt) {
        const d = new Date(promo.endsAt);
        if (!Number.isNaN(d.getTime())) return d;
    }
    const kind = promo.timerKind || "hour_ist";
    if (kind === "day_ist") return endOfDayIST();
    if (kind === "duel_24h") return new Date(Date.now() + 24 * 3600000);
    const mins = minutesLeftInHourIST();
    return new Date(Date.now() + Math.max(1, mins) * 60000);
}

function enrichPromo(raw) {
    const endsAt = resolveEndsAt(raw);
    const secondsLeft = Math.max(0, Math.floor((endsAt.getTime() - Date.now()) / 1000));
    return {
        id: raw.id || "promo",
        title: String(raw.title || "Study Journey").slice(0, 80),
        message: String(raw.message || "").slice(0, 220),
        imageUrl: String(raw.imageUrl || "").slice(0, 512),
        joinRoute: String(raw.joinRoute || "/study-journey").slice(0, 120),
        joinLabel: String(raw.joinLabel || "Join Now").slice(0, 32),
        badge: String(raw.badge || "NEW").slice(0, 16),
        endsAt: endsAt.toISOString(),
        secondsLeft,
        timerLabel: secondsLeft > 0 ? formatSecondsLeft(secondsLeft) : "Ended",
        pushStyle: true,
    };
}

function formatSecondsLeft(totalSec) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export async function getActiveEngagementPromos(limit = 2) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || config.features?.engagementPromos === false) return [];

    const configured = Array.isArray(config.engagementPromos) && config.engagementPromos.length
        ? config.engagementPromos
        : DEFAULT_PROMOS;

    const active = configured
        .filter((p) => p && p.enabled !== false)
        .map(enrichPromo)
        .filter((p) => p.secondsLeft > 0)
        .sort((a, b) => a.secondsLeft - b.secondsLeft);

    if (!active.length) {
        return configured
            .filter((p) => p && p.enabled !== false)
            .slice(0, limit)
            .map(enrichPromo);
    }

    return active.slice(0, limit);
}

export async function getPrimaryEngagementPromo() {
    const promos = await getActiveEngagementPromos(1);
    return promos[0] || null;
}

/** Flipkart / Amazon style rich push — big webp image + timer + Join deep link */
export function buildEngagementPushPayload(promo) {
    const enriched = enrichPromo(promo);
    const timer = enriched.timerLabel;
    const route = enriched.joinRoute || "/study-journey";
    const bigText = [
        enriched.title,
        "",
        enriched.message,
        "",
        `⏰ Ends in ${timer}. Tap Join before the window closes.`,
    ].join("\n");

    return {
        title: `🔥 ${enriched.title}`,
        body: `⏰ ${timer} left · ${enriched.message.slice(0, 100)}`,
        link: route,
        route,
        type: "study_journey_engagement",
        imageUrl: enriched.imageUrl,
        bigText,
        timerEndsAt: enriched.endsAt,
        actionLabel: enriched.joinLabel || "Join",
        promoId: enriched.id,
        data: {
            promoId: enriched.id,
            timerEndsAt: enriched.endsAt,
            actionLabel: enriched.joinLabel || "Join",
            bigText,
            badge: enriched.badge || "LIVE",
        },
    };
}

export async function sendEngagementPushToUser(userId, promo) {
    if (!userId || !promo) return false;
    if (!(await canSendAutomatedPush(String(userId)))) return false;

    const user = await User.findById(userId)
        .select("+fcmToken +fcmTokens notificationPrefs name")
        .lean();
    if (!user || !collectFcmTokensFromLeanUser(user).length) return false;

    const payload = buildEngagementPushPayload(promo);
    const ok = await sendAIPCNotification(userId, payload.title, payload.body, payload);
    if (ok) await markAutomatedPushSent(String(userId));
    return ok;
}
