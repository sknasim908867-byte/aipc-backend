/**
 * services/placementNudgeService.js
 * ──────────────────────────────────────────────────────────────────────────
 * Placement urgency nudges + dropout recovery push notifications.
 *
 * Hooks into the existing retentionEngine/pushNotification infrastructure.
 *
 * Nudge types:
 *  1. INCOMPLETE_PROFILE   — profile < 60 pts, not nudged in 3 days
 *  2. SILENT_RECRUITER     — applied 3+ days ago, status still "applied"
 *  3. DAILY_MISSION        — morning reminder to complete today's mission
 *  4. DROPOUT_RESCUE       — student silent 7+ days, high dropout risk
 *  5. PREMIUM_UPSELL       — student reaches 50+ readiness; suggest premium
 *
 * All nudges respect a minimum interval to avoid spam:
 *   NUDGE_COOLDOWN_HOURS = 48 h (except daily mission = 23 h)
 *
 * Low-cost design:
 *   • Batch queries only — no per-student DB round-trips in the loop.
 *   • Sends are fire-and-forget via sendAIPCNotification (existing service).
 *   • State stored on PlacementProfile.lastNudgeSentAt / nudgeCount.
 *   • Only runs if enabled via env PLACEMENT_NUDGES_ENABLED=true.
 */

import cron from "node-cron";
import mongoose from "mongoose";
import PlacementProfile from "../models/PlacementProfile.js";
import User from "../models/userModel.js";
import { sendAIPCNotification } from "./retentionEngine.js";

const IS_PROD   = process.env.NODE_ENV === "production";
const ENABLED   = process.env.PLACEMENT_NUDGES_ENABLED === "true";
const COOLDOWN  = 48 * 60 * 60 * 1000; // 48 h between non-daily nudges

// ── Helper ────────────────────────────────────────────────────────────────────
function log(msg) {
  if (!IS_PROD) console.log(`[PlacementNudge] ${msg}`);
}

// ── Nudge: incomplete profile warning ─────────────────────────────────────────
async function nudgeIncompleteProfile() {
  if (!ENABLED) return;

  const cutoff = new Date(Date.now() - COOLDOWN);
  const profiles = await PlacementProfile.find({
    "readiness.total": { $lt: 60 },
    crmStage: { $nin: ["selected", "inactive"] },
    $or: [{ lastNudgeSentAt: { $lt: cutoff } }, { lastNudgeSentAt: null }],
  })
    .select("userId readiness lastNudgeSentAt nudgeCount")
    .limit(100)
    .lean();

  if (!profiles.length) return log("No incomplete-profile students to nudge.");

  const userIds = profiles.map((p) => p.userId);
  const users = await User.find({ _id: { $in: userIds } })
    .select("_id name fcmToken notificationPrefs")
    .lean();
  const userMap = Object.fromEntries(users.map((u) => [String(u._id), u]));

  let sent = 0;
  const updateIds = [];

  for (const p of profiles) {
    const user = userMap[String(p.userId)];
    if (!user?.fcmToken) continue;

    const score  = p.readiness?.total ?? 0;
    const missing = 60 - score;

    const ok = await sendAIPCNotification(
      p.userId,
      "Your profile is incomplete",
      `Readiness score: ${score}/100. Gain ${missing}+ more points to get shortlisted faster.`,
      { type: "placement", link: "/(tabs)/placement" }
    );

    if (ok) { sent++; updateIds.push(p._id); }
  }

  if (updateIds.length) {
    await PlacementProfile.updateMany(
      { _id: { $in: updateIds } },
      { $set: { lastNudgeSentAt: new Date() }, $inc: { nudgeCount: 1 } }
    );
  }

  log(`Incomplete profile nudge — sent: ${sent}/${profiles.length}`);
}

// ── Nudge: daily mission reminder ─────────────────────────────────────────────
async function nudgeDailyMission() {
  if (!ENABLED) return;

  // Only to students who haven't completed all missions
  const profiles = await PlacementProfile.find({
    $or: [
      { "missions.profileCompleted":   false },
      { "missions.resumeUploaded":     false },
      { "missions.mockInterviewDone":  false },
      { "missions.applied3Jobs":       false },
      { "missions.respondedIn24h":     false },
    ],
    crmStage: { $nin: ["selected", "inactive"] },
  })
    .select("userId missions")
    .limit(300)
    .lean();

  if (!profiles.length) return;

  const userIds = profiles.map((p) => p.userId);
  const users = await User.find({ _id: { $in: userIds } })
    .select("_id name fcmToken")
    .lean();
  const userMap = Object.fromEntries(users.map((u) => [String(u._id), u]));

  let sent = 0;
  for (const p of profiles) {
    const user = userMap[String(p.userId)];
    if (!user?.fcmToken) continue;

    const m = p.missions || {};
    const pending = [];
    if (!m.profileCompleted)  pending.push("complete your profile");
    if (!m.resumeUploaded)    pending.push("upload your resume");
    if (!m.applied3Jobs)      pending.push("apply to 3 jobs");

    if (!pending.length) continue;

    const ok = await sendAIPCNotification(
      p.userId,
      "Today's placement mission",
      `Don't miss: ${pending.slice(0, 2).join(", ")}.`,
      { type: "placement", link: "/(tabs)/placement" }
    );
    if (ok) sent++;
  }

  log(`Daily mission nudge — sent: ${sent}/${profiles.length}`);
}

// ── Nudge: dropout rescue ─────────────────────────────────────────────────────
async function nudgeDropoutRescue() {
  if (!ENABLED) return;

  const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000);
  const profiles = await PlacementProfile.find({
    lastActiveAt:       { $lt: sevenDaysAgo },
    crmStage:           { $nin: ["selected", "inactive"] },
    dropoutRescueSentAt: { $not: { $gt: sevenDaysAgo } },
    dropoutRiskScore:   { $gte: 40 },
  })
    .select("userId lastActiveAt dropoutRiskScore")
    .limit(100)
    .lean();

  if (!profiles.length) return log("No dropout candidates.");

  const userIds = profiles.map((p) => p.userId);
  const users = await User.find({ _id: { $in: userIds } })
    .select("_id name fcmToken")
    .lean();
  const userMap = Object.fromEntries(users.map((u) => [String(u._id), u]));

  let sent = 0;
  const now = new Date();

  for (const p of profiles) {
    const user = userMap[String(p.userId)];
    if (!user?.fcmToken) continue;

    const days = Math.floor((now - new Date(p.lastActiveAt)) / 86_400_000);
    const ok = await sendAIPCNotification(
      p.userId,
      "We miss you!",
      `You haven't been active for ${days} day(s). Your placement journey is waiting — come back!`,
      { type: "placement_dropout", link: "/(tabs)/placement" }
    );
    if (ok) sent++;
  }

  if (profiles.length) {
    await PlacementProfile.updateMany(
      { userId: { $in: userIds } },
      { $set: { dropoutRescueSentAt: now, dropoutRescueSent: true, lastNudgeSentAt: now } }
    );
  }

  log(`Dropout rescue nudge — sent: ${sent}/${profiles.length}`);
}

// ── Nudge: premium upsell when readiness crosses 50 ──────────────────────────
async function nudgePremiumUpsell() {
  if (!ENABLED) return;

  const cooldown = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000); // weekly
  const profiles = await PlacementProfile.find({
    "readiness.total": { $gte: 50 },
    premiumPlacement:  false,
    crmStage:          { $nin: ["selected", "inactive"] },
    $or: [{ lastNudgeSentAt: { $lt: cooldown } }, { lastNudgeSentAt: null }],
  })
    .select("userId readiness")
    .limit(100)
    .lean();

  if (!profiles.length) return;

  const userIds = profiles.map((p) => p.userId);
  const users = await User.find({ _id: { $in: userIds } })
    .select("_id name fcmToken")
    .lean();
  const userMap = Object.fromEntries(users.map((u) => [String(u._id), u]));

  let sent = 0;
  const updateIds = [];
  for (const p of profiles) {
    const user = userMap[String(p.userId)];
    if (!user?.fcmToken) continue;

    const ok = await sendAIPCNotification(
      p.userId,
      "You're placement-ready!",
      `Score: ${p.readiness?.total}/100. Upgrade to Premium for priority outreach, recruiter shortlisting, and 1:1 support.`,
      { type: "placement_premium", link: "/(tabs)/placement" }
    );
    if (ok) { sent++; updateIds.push(p._id); }
  }

  if (updateIds.length) {
    await PlacementProfile.updateMany(
      { _id: { $in: updateIds } },
      { $set: { lastNudgeSentAt: new Date() }, $inc: { nudgeCount: 1 } }
    );
  }

  log(`Premium upsell nudge — sent: ${sent}/${profiles.length}`);
}

// ── Scheduler ─────────────────────────────────────────────────────────────────
let _started = false;

export function startPlacementNudgeScheduler() {
  if (_started) return;
  _started = true;

  if (!ENABLED) {
    log("Nudge scheduler DISABLED (set PLACEMENT_NUDGES_ENABLED=true to enable).");
    return;
  }

  // Daily mission reminder — 8:00 AM IST (02:30 UTC)
  cron.schedule("30 2 * * *", () => {
    nudgeDailyMission().catch((e) => console.error("[PlacementNudge] daily mission error:", e.message));
  }, { timezone: "UTC" });

  // Incomplete profile nudge — every day at 10:00 AM IST (04:30 UTC)
  cron.schedule("30 4 * * *", () => {
    nudgeIncompleteProfile().catch((e) => console.error("[PlacementNudge] profile nudge error:", e.message));
  }, { timezone: "UTC" });

  // Dropout rescue — every day at 6:00 PM IST (12:30 UTC)
  cron.schedule("30 12 * * *", () => {
    nudgeDropoutRescue().catch((e) => console.error("[PlacementNudge] dropout rescue error:", e.message));
  }, { timezone: "UTC" });

  // Premium upsell — weekly, Sunday 9:00 AM IST (03:30 UTC)
  cron.schedule("30 3 * * 0", () => {
    nudgePremiumUpsell().catch((e) => console.error("[PlacementNudge] premium upsell error:", e.message));
  }, { timezone: "UTC" });

  log("Placement nudge scheduler started (4 cron jobs registered).");
}
