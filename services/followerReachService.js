/**
 * Unified follower resolution for push notifications.
 * Merges YoloFollow (live rooms) with User.followers (main social graph).
 */

import mongoose from "mongoose";
import User from "../models/userModel.js";
import YoloFollow from "../models/YoloFollow.js";
import {
    buildUserLookupOr,
    expandExcludeUserIds,
    userDocMatchesExcludeSet,
} from "../utils/pushActorExclusion.js";

export { buildUserLookupOr, expandExcludeUserIds, userDocMatchesExcludeSet };

/**
 * Keep YoloFollow in sync when a user follows via the main social API.
 */
export async function syncYoloFollowEdge(followerId, followingId) {
  const follower = String(followerId || "").trim();
  const following = String(followingId || "").trim();
  if (!follower || !following || follower === following) return;

  await YoloFollow.updateOne(
    { follower, following },
    { $setOnInsert: { follower, following, createdAt: new Date() } },
    { upsert: true },
  ).catch(() => {});
}

/**
 * Follower user ids for one or more hosts (YoloFollow + User.followers).
 * Hosts / actors are never included (even when _id vs userId differs).
 * @param {string[]} hostUserIds
 * @param {{ excludeIds?: string[] }} [options]
 */
export async function collectFollowerUserIdsForHosts(hostUserIds, options = {}) {
    const hosts = [...new Set((hostUserIds || []).map((id) => String(id).trim()).filter(Boolean))];
    if (!hosts.length) return [];

    const exclude = await expandExcludeUserIds([
        ...hosts,
        ...(options.excludeIds || []),
    ]);

    const [yoloDocs, hostUsers] = await Promise.all([
        YoloFollow.find({ following: { $in: hosts } }, "follower").lean(),
        (async () => {
            const or = buildUserLookupOr(hosts);
            if (!or.length) return [];
            return User.find({ $or: or }).select("followers").lean();
        })(),
    ]);

    const out = new Set();
    for (const doc of yoloDocs) {
        const id = String(doc?.follower || "").trim();
        if (id && !exclude.has(id)) out.add(id);
    }
    for (const host of hostUsers) {
        for (const fid of host.followers || []) {
            const id = String(fid).trim();
            if (id && !exclude.has(id)) out.add(id);
        }
    }

    const candidateIds = [...out];
    if (!candidateIds.length) return [];

    const or = buildUserLookupOr(candidateIds);
    if (!or.length) return candidateIds;

    const followerUsers = await User.find({ $or: or }).select("_id userId").lean();

    const filtered = [];
    for (const id of candidateIds) {
        const u = followerUsers.find(
            (doc) => String(doc._id) === id || String(doc.userId || "").trim() === id,
        );
        if (u && userDocMatchesExcludeSet(u, exclude)) continue;
        if (!u && exclude.has(id)) continue;
        filtered.push(u?._id ? String(u._id) : id);
    }
    return [...new Set(filtered)];
}

/**
 * Load users with FCM tokens + prefs for follower fan-out.
 */
export async function loadFollowerUsersWithPushTokens(followerUserIds) {
  const ids = [...new Set((followerUserIds || []).map((id) => String(id).trim()).filter(Boolean))];
  if (!ids.length) return [];

  const or = buildUserLookupOr(ids);
  if (!or.length) return [];

  return User.find({
    $and: [
      { $or: or },
      {
        $or: [
          { fcmToken: { $exists: true, $nin: [null, ""] } },
          { fcmTokens: { $exists: true, $ne: {} } },
        ],
      },
    ],
  })
    .select("+fcmToken +fcmTokens notificationPrefs following")
    .lean();
}
