import mongoose from "mongoose";
import { gzip, gunzip } from "zlib";
import { promisify } from "util";
import User from "../models/userModel.js";
import Message from "../models/Message.js";
import { enqueueDirectMessage } from "../services/directMessageQueue.js";
import { emitDirectMessage, presenceKey } from "../socket/socialMessagingSocket.js";
import { pushEngagementToUserIds, directMessagePayload, messageRequestPayload } from "../services/engagementPushService.js";
import { publicUserPhotoUrl, resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import redis, { isRedisReady } from "../config/redis.js";
import {
  getActiveRestriction,
  isSenderRestrictedFromReceiver,
  parseRestrictDuration,
  serializeRestriction,
} from "../services/messageRestrictionService.js";
import MessageRestriction from "../models/MessageRestriction.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const MAX_PLAINTEXT_LEN = 16_384;
const DEFAULT_THREAD_LIMIT = 30;
const MAX_THREAD_LIMIT = 100;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;
/** WhatsApp-style server retention — messages purge after 24h (TTL index + query filter). */
export const DM_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Edit window — 15 minutes after send. */
export const DM_EDIT_WINDOW_MS = 15 * 60 * 1000;
/** Delete-for-everyone window — 1 hour after send. */
export const DM_DELETE_ALL_WINDOW_MS = 60 * 60 * 1000;

/** Inbox list cache — avoids repeat aggregate + gunzip under tab-switch load. */
const INBOX_CACHE_TTL_SEC = 45;

const inboxCacheKey = (userId) => `aipc:inbox:v1:${asIdString(userId)}`;

async function getInboxFromCache(userId) {
  if (!isRedisReady()) return null;
  try {
    const raw = await redis.get(inboxCacheKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function setInboxCache(userId, data) {
  if (!isRedisReady() || !Array.isArray(data)) return;
  try {
    await redis.setex(inboxCacheKey(userId), INBOX_CACHE_TTL_SEC, JSON.stringify(data));
  } catch {
    /* non-fatal */
  }
}

/** Bust cached inbox for one or more users (fire-and-forget). */
export function invalidateInboxCache(...userIds) {
  if (!isRedisReady()) return;
  const unique = [...new Set(userIds.map((id) => asIdString(id)).filter(Boolean))];
  for (const uid of unique) {
    redis.del(inboxCacheKey(uid)).catch(() => {});
  }
}

const dmRetentionCutoff = () => new Date(Date.now() - DM_RETENTION_MS);

async function threadExistsBetween(userA, userB) {
  const a = new mongoose.Types.ObjectId(String(userA));
  const b = new mongoose.Types.ObjectId(String(userB));
  const exists = await Message.exists({
    $or: [{ sender: a, receiver: b }, { sender: b, receiver: a }],
    timestamp: { $gte: dmRetentionCutoff() },
  });
  return Boolean(exists);
}

const asIdString = (v) => String(v ?? "");

/** DM peer param: MongoDB _id or public @userId (legacy app deep links). */
async function resolvePeerObjectId(raw) {
    const s = String(raw || "").trim();
    if (!s) return null;
    if (mongoose.Types.ObjectId.isValid(s)) {
        return new mongoose.Types.ObjectId(s);
    }
    const byHandle = await User.findOne({ userId: s }).select("_id").lean();
    if (!byHandle?._id) return null;
    return new mongoose.Types.ObjectId(String(byHandle._id));
}

const hasUserId = (arr, userId) => {
  if (!Array.isArray(arr)) return false;
  const target = asIdString(userId);
  return arr.some((id) => asIdString(id) === target);
};

/** @returns {{ role: 'blocker'|'blocked', code: string, message: string } | null} */
export function resolveDmBlockState(myBlockedUsers, peerBlockedUsers, myId, peerId) {
  const iBlockedThem = hasUserId(myBlockedUsers, peerId);
  const theyBlockedMe = hasUserId(peerBlockedUsers, myId);
  if (iBlockedThem) {
    return {
      role: 'blocker',
      code: 'YOU_BLOCKED_USER',
      message: 'You blocked this user. Unblock them to send messages.',
    };
  }
  if (theyBlockedMe) {
    return {
      role: 'blocked',
      code: 'USER_BLOCKED_YOU',
      message: "You can't message this user.",
    };
  }
  return null;
}

const normalizeQueryInt = (raw, fallback) => {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
};

async function decodeStoredContent(content, contentEncoding) {
  if (!content) return "";
  if (contentEncoding !== "gzip-base64") return String(content);

  try {
    const buf = Buffer.from(String(content), "base64");
    const out = await gunzipAsync(buf);
    return out.toString("utf8");
  } catch {
    return String(content);
  }
}

async function toClientMessage(doc) {
  if (!doc) return null;

  const text = await decodeStoredContent(doc.content, doc.contentEncoding);
  const createdAt = doc.timestamp ? new Date(doc.timestamp) : new Date();
  const senderRaw = doc.sender;
  const receiverRaw = doc.receiver;

  const sender =
    senderRaw && typeof senderRaw === "object" && senderRaw._id
      ? {
          _id: asIdString(senderRaw._id),
          name: senderRaw.name || "",
          photoUrl: senderRaw.photoUrl || "",
        }
      : asIdString(senderRaw);

  const receiver =
    receiverRaw && typeof receiverRaw === "object" && receiverRaw._id
      ? {
          _id: asIdString(receiverRaw._id),
          name: receiverRaw.name || "",
          photoUrl: receiverRaw.photoUrl || "",
        }
      : asIdString(receiverRaw);

  return {
    _id: asIdString(doc._id),
    sender,
    receiver,
    text: doc.deletedForAll ? "" : text,
    mediaUrl: doc.deletedForAll ? "" : (doc.mediaUrl || ""),
    mediaFileName: doc.deletedForAll ? "" : (doc.mediaFileName || ""),
    mediaMime: doc.deletedForAll ? "" : (doc.mediaMime || ""),
    mediaKind: doc.deletedForAll ? "" : (doc.mediaKind || ""),
    status: doc.status || "sent",
    deletedForAll: Boolean(doc.deletedForAll),
    editedAt: doc.editedAt ? new Date(doc.editedAt).toISOString() : null,
    createdAt: createdAt.toISOString(),
    timestamp: createdAt.toISOString(),
  };
}

function buildPresence(lastActive, showLastSeen) {
  const ts = lastActive ? new Date(lastActive).getTime() : 0;
  const isOnline = Number.isFinite(ts) && ts > 0 && Date.now() - ts <= ONLINE_WINDOW_MS;
  if (isOnline) {
    return { isOnline: true, showLastSeen: showLastSeen !== false, label: "Online" };
  }
  if (showLastSeen === false) {
    return { isOnline: false, showLastSeen: false, label: "Offline" };
  }
  if (!ts) {
    return { isOnline: false, showLastSeen: true, label: "Offline" };
  }
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return { isOnline: false, showLastSeen: true, label: "Last seen just now" };
  if (diffSec < 3600) {
    return { isOnline: false, showLastSeen: true, label: `Last seen ${Math.floor(diffSec / 60)}m ago` };
  }
  if (diffSec < 86400) {
    return { isOnline: false, showLastSeen: true, label: `Last seen ${Math.floor(diffSec / 3600)}h ago` };
  }
  if (diffSec < 604800) {
    return { isOnline: false, showLastSeen: true, label: `Last seen ${Math.floor(diffSec / 86400)}d ago` };
  }
  const d = new Date(ts);
  return {
    isOnline: false,
    showLastSeen: true,
    label: `Last seen ${d.toLocaleDateString("en-IN", { day: "numeric", month: "short" })}`,
  };
}

function mapPeerForClient(u, redisOnline = false) {
  if (!u) return null;
  const showLastSeen = u?.privacy?.showLastSeen !== false;
  const lastActive = u.lastActive ? new Date(u.lastActive).toISOString() : null;
  const presence = buildPresence(u.lastActive, showLastSeen);
  const isOnline = redisOnline || presence.isOnline;
  return {
    _id: asIdString(u._id),
    name: u.name || "User",
    userId: u.userId || "",
    photoUrl: publicUserPhotoUrl(u.photoUrl),
    lastActive,
    showLastSeen,
    isOnline,
    presenceLabel: isOnline ? "Online" : presence.label,
  };
}

async function batchRedisOnline(userIds) {
  const online = new Set();
  if (!redis || redis.status !== "ready" || !userIds.length) return online;
  try {
    const pipeline = redis.pipeline();
    for (const id of userIds) pipeline.exists(presenceKey(id));
    const results = await pipeline.exec();
    userIds.forEach((id, i) => {
      if (results?.[i]?.[1] === 1) online.add(asIdString(id));
    });
  } catch {
    /* non-fatal */
  }
  return online;
}

/**
 * Builds inbox rows (Mongo aggregate + gunzip). Used by GET /conversations and Redis cache fill.
 * @param {string|import('mongoose').Types.ObjectId} myId
 * @returns {Promise<object[]>}
 */
async function buildConversationsInboxList(myId) {
  const myObjId = new mongoose.Types.ObjectId(String(myId));

  const me = await User.findById(myObjId).select("hiddenDmPeers following followers").lean();
  const hiddenSet = new Set((me?.hiddenDmPeers || []).map((id) => asIdString(id)));
  const followingSet = new Set((me?.following || []).map((id) => asIdString(id)));
  const followersSet = new Set((me?.followers || []).map((id) => asIdString(id)));

  const retentionCutoff = dmRetentionCutoff();

  const convoRows = await Message.aggregate([
    {
      $match: {
        $or: [{ sender: myObjId }, { receiver: myObjId }],
        timestamp: { $gte: retentionCutoff },
      },
    },
    {
      $project: {
        sender: 1,
        receiver: 1,
        content: 1,
        contentEncoding: 1,
        mediaUrl: 1,
        status: 1,
        timestamp: 1,
        peerId: {
          $cond: [{ $eq: ["$sender", myObjId] }, "$receiver", "$sender"],
        },
      },
    },
    { $sort: { timestamp: -1, _id: -1 } },
    {
      $group: {
        _id: "$peerId",
        updatedAt: { $first: "$timestamp" },
        lastMessageDoc: { $first: "$$ROOT" },
        unreadCount: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ["$receiver", myObjId] },
                  { $ne: ["$status", "seen"] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
    { $sort: { updatedAt: -1, _id: -1 } },
    { $limit: 500 },
  ]);

  const peerIds = convoRows.map((row) => row?._id).filter(Boolean);
  const peerUsers = await User.find({ _id: { $in: peerIds } })
    .select("name photoUrl userId lastActive privacy.showLastSeen")
    .lean();

  const userMap = new Map(peerUsers.map((u) => [asIdString(u._id), u]));
  const redisOnlineSet = await batchRedisOnline(peerIds);

  const visibleRows = convoRows.filter((row) => {
    const peerId = asIdString(row?._id);
    return peerId && !hiddenSet.has(peerId) && userMap.has(peerId);
  });

  const data = (await Promise.all(
    visibleRows.map(async (row) => {
      const peerId = asIdString(row?._id);
      const user = userMap.get(peerId);
      const lastMessage = await toClientMessage(row.lastMessageDoc);
      const peer = mapPeerForClient(user, redisOnlineSet.has(peerId));
      if (!peer) return null;
      return {
        user: peer,
        lastMessage,
        unreadCount: Number(row.unreadCount || 0),
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : new Date().toISOString(),
        iFollow: followingSet.has(peerId),
        theyFollowMe: followersSet.has(peerId),
        isMutual: followingSet.has(peerId) && followersSet.has(peerId),
        isMessageRequest: !followingSet.has(peerId),
        presence: {
          isOnline: peer.isOnline,
          label: peer.presenceLabel,
          showLastSeen: peer.showLastSeen,
        },
      };
    }),
  )).filter(Boolean);

  return data;
}

/**
 * GET /social/messages/conversations
 * Returns inbox-style list grouped by peer user.
 */
export async function getConversations(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    if (!myId || !mongoose.Types.ObjectId.isValid(String(myId))) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }

    const cached = await getInboxFromCache(myId);
    if (cached) {
      res.setHeader("X-Inbox-Cache", "HIT");
      return res.json({ success: true, data: cached });
    }

    const data = await buildConversationsInboxList(myId);
    await setInboxCache(myId, data);
    res.setHeader("X-Inbox-Cache", "MISS");
    return res.json({ success: true, data });
  } catch (err) {
    console.error("[getConversations]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not load conversations." });
  }
}

/**
 * GET /social/messages/contacts
 * People you follow with presence (Facebook-style active row).
 */
export async function getMutualContacts(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    if (!myId || !mongoose.Types.ObjectId.isValid(String(myId))) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }

    const me = await User.findById(myId)
      .select("following blockedUsers")
      .lean();
    if (!me) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }

    const blockedSet = new Set((me.blockedUsers || []).map((id) => asIdString(id)));
    const contactIds = (me.following || [])
      .map((id) => asIdString(id))
      .filter((id) => !blockedSet.has(id) && id !== asIdString(myId));
    if (!contactIds.length) {
      return res.json({ success: true, data: [] });
    }

    const contactOids = contactIds
      .map((id) => (mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : null))
      .filter(Boolean);

    const users = await User.find({
      _id: { $in: contactOids },
      accountDeletedAt: null,
      isBanned: { $ne: true },
    })
      .select("name photoUrl userId lastActive privacy.showLastSeen")
      .sort({ lastActive: -1 })
      .limit(40)
      .lean();

    const redisOnlineSet = await batchRedisOnline(contactOids);
    const data = users.map((u) => mapPeerForClient(u, redisOnlineSet.has(asIdString(u._id)))).filter(Boolean);
    data.sort((a, b) => {
      if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
      const aT = new Date(a.lastActive || 0).getTime();
      const bT = new Date(b.lastActive || 0).getTime();
      return bT - aT;
    });

    return res.json({ success: true, data });
  } catch (err) {
    console.error("[getMutualContacts]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not load contacts." });
  }
}

/**
 * GET /social/messages/:userId?page=1&limit=30
 * Returns direct thread with a single peer.
 */
export async function getThread(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const peerId = req.params?.userId;

    if (!myId || !mongoose.Types.ObjectId.isValid(String(myId))) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }
        const page = Math.max(1, normalizeQueryInt(req.query?.page, 1));
        const limit = Math.min(
            MAX_THREAD_LIMIT,
            Math.max(1, normalizeQueryInt(req.query?.limit, DEFAULT_THREAD_LIMIT))
        );
        const skip = (page - 1) * limit;

        const myObjId = new mongoose.Types.ObjectId(String(myId));
        const peerObjId = await resolvePeerObjectId(peerId);
        if (!peerObjId) {
            return res.status(400).json({ success: false, message: "Invalid userId." });
        }

    const filter = {
      $or: [
        { sender: myObjId, receiver: peerObjId },
        { sender: peerObjId, receiver: myObjId },
      ],
      timestamp: { $gte: dmRetentionCutoff() },
      deletedFor: { $nin: [myObjId] },
    };

    const [peerUser, meUser] = await Promise.all([
      User.findById(peerObjId)
        .select("name photoUrl userId lastActive privacy.showLastSeen blockedUsers")
        .lean(),
      User.findById(myObjId)
        .select("dmPinnedMessages following followers blockedUsers")
        .lean(),
    ]);
    const pinnedRow = meUser?.dmPinnedMessages?.get?.(String(peerObjId))
      || meUser?.dmPinnedMessages?.[String(peerObjId)]
      || null;
    const peerIdStr = String(peerObjId);
    const iFollow = hasUserId(meUser?.following, peerIdStr);
    const theyFollowMe = hasUserId(meUser?.followers, peerIdStr);

    const redisOnlineSet = await batchRedisOnline([peerObjId]);

    // Opening thread counts as delivered for previously undelivered inbound messages.
    await Message.updateMany(
      { sender: peerObjId, receiver: myObjId, status: "sent" },
      { $set: { status: "delivered" } }
    ).catch(() => {});

    const [rows, total] = await Promise.all([
      Message.find(filter)
        .sort({ timestamp: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate("sender", "name photoUrl")
        .lean(),
      Message.countDocuments(filter),
    ]);

    const [restrictionOnPeer, restrictionOnMe] = await Promise.all([
      getActiveRestriction(myId, peerId),
      getActiveRestriction(peerId, myId),
    ]);

    const dmBlock = resolveDmBlockState(
      meUser?.blockedUsers,
      peerUser?.blockedUsers,
      myId,
      peerIdStr,
    );

    const data = await Promise.all(rows.map((row) => toClientMessage(row)));
    const hasMore = skip + rows.length < total;

    return res.json({
      success: true,
      data,
      hasMore,
      peer: mapPeerForClient(peerUser, redisOnlineSet.has(peerIdStr)),
      pinnedMessageId: pinnedRow?.messageId || null,
      iFollow,
      theyFollowMe,
      isMessageRequest: !iFollow,
      messagingRestriction: restrictionOnPeer
        ? { role: "restrictor", ...serializeRestriction(restrictionOnPeer) }
        : restrictionOnMe
          ? { role: "restricted", ...serializeRestriction(restrictionOnMe) }
          : null,
      dmBlock,
    });
  } catch (err) {
    console.error("[getThread]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not load messages." });
  }
}

/**
 * POST /social/messages/:userId
 * Body: { text: string, mediaUrl?: string }
 *
 * Backward-compatible alias support:
 * POST /social/messages/send
 * Body: { receiverId: string, content: string, mediaUrl?: string }
 */
export async function sendMessage(req, res) {
  try {
    const senderId = req.user?._id ?? req.user?.id;
    if (!senderId) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }

    const receiverId = req.params?.userId || req.body?.receiverId;
    const inputText =
      typeof req.body?.text === "string"
        ? req.body.text
        : typeof req.body?.content === "string"
          ? req.body.content
          : "";
    const mediaUrl = req.body?.mediaUrl;
    const mediaFileName = typeof req.body?.mediaFileName === "string" ? req.body.mediaFileName.trim().slice(0, 260) : "";
    const mediaMime = typeof req.body?.mediaMime === "string" ? req.body.mediaMime.trim().slice(0, 120) : "";
    const mediaKindRaw = typeof req.body?.mediaKind === "string" ? req.body.mediaKind.trim() : "";
    const mediaKind = ["image", "document", "gif"].includes(mediaKindRaw) ? mediaKindRaw : "";

    if (!receiverId || typeof receiverId !== "string") {
      return res.status(400).json({ success: false, message: "receiverId is required." });
    }
    const receiverObjId = await resolvePeerObjectId(receiverId);
    if (!receiverObjId) {
      return res.status(400).json({ success: false, message: "Invalid receiverId." });
    }
    const receiverIdStr = String(receiverObjId);
    if (receiverIdStr === String(senderId)) {
      return res.status(400).json({ success: false, message: "Cannot message yourself." });
    }

    let text = String(inputText || "").trim();
    const hasMedia = typeof mediaUrl === "string" && mediaUrl.trim().length > 0;
    if (!text.length && !hasMedia) {
      return res.status(400).json({ success: false, message: "text or media is required." });
    }
    if (!text.length && hasMedia) {
      text = mediaKind === "document"
        ? `📄 ${mediaFileName || "Document"}`
        : mediaKind === "gif"
          ? "🎬 GIF"
          : "📷 Photo";
    }
    if (text.length > MAX_PLAINTEXT_LEN) {
      return res.status(400).json({ success: false, message: "text too long." });
    }

    const [senderUser, receiverUser] = await Promise.all([
      User.findById(senderId).select("name photoUrl following blockedUsers").lean(),
      User.findById(receiverIdStr).select("+fcmToken +fcmTokens notificationPrefs following blockedUsers").lean(),
    ]);

    if (!senderUser) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }
    if (!receiverUser) {
      return res.status(404).json({ success: false, message: "Receiver not found." });
    }

    const senderBlockedReceiver = hasUserId(senderUser.blockedUsers, receiverIdStr);
    const receiverBlockedSender = hasUserId(receiverUser.blockedUsers, senderId);
    if (senderBlockedReceiver || receiverBlockedSender) {
      const blockState = resolveDmBlockState(
        senderUser.blockedUsers,
        receiverUser.blockedUsers,
        senderId,
        receiverIdStr,
      );
      return res.status(403).json({
        success: false,
        code: blockState?.code || 'USER_BLOCKED',
        message: blockState?.message || "You can't message this user.",
      });
    }

    const activeRestriction = await isSenderRestrictedFromReceiver(senderId, receiverIdStr);
    if (activeRestriction) {
      return res.status(403).json({
        success: false,
        code: "MESSAGING_RESTRICTED",
        message: "You cannot message this user right now.",
        restrictedUntil: new Date(activeRestriction.expiresAt).toISOString(),
        durationKey: activeRestriction.durationKey || "24h",
      });
    }

    const senderFollowsReceiver = hasUserId(senderUser.following, receiverIdStr);
    const receiverFollowsSender = hasUserId(receiverUser.following, senderId);
    const hasThread = await threadExistsBetween(senderId, receiverIdStr);

    // Instagram / Messenger: follow them OR they follow you OR existing chat.
    if (!senderFollowsReceiver && !receiverFollowsSender && !hasThread) {
      return res.status(403).json({
        success: false,
        code: "FOLLOW_REQUIRED",
        message: "Follow each other or wait for them to follow you to start messaging.",
      });
    }

    const messageId = new mongoose.Types.ObjectId();
    const ts = new Date();
    const gz = await gzipAsync(Buffer.from(text, "utf8"));
    const contentStored = gz.toString("base64");

    let receiverOnline = false;
    if (redis && redis.status === "ready") {
      try {
        const n = await redis.exists(presenceKey(receiverIdStr));
        receiverOnline = n === 1;
      } catch {
        receiverOnline = false;
      }
    }

    const status = receiverOnline ? "delivered" : "sent";

    const doc = {
      _id: messageId,
      sender: new mongoose.Types.ObjectId(String(senderId)),
      receiver: receiverObjId,
      content: contentStored,
      contentEncoding: "gzip-base64",
      mediaUrl: typeof mediaUrl === "string" ? mediaUrl.trim().slice(0, 2048) : "",
      mediaFileName,
      mediaMime,
      mediaKind,
      status,
      timestamp: ts,
    };

    await enqueueDirectMessage(doc);

    invalidateInboxCache(senderId, receiverIdStr);

    void User.findByIdAndUpdate(senderId, {
      $pull: { hiddenDmPeers: receiverObjId },
    }).catch(() => {});
    void User.findByIdAndUpdate(receiverIdStr, {
      $pull: { hiddenDmPeers: new mongoose.Types.ObjectId(String(senderId)) },
    }).catch(() => {});

    void pushEngagementToUserIds(
      [receiverIdStr],
      receiverFollowsSender
        ? directMessagePayload(
          {
            _id: senderId,
            name: senderUser.name,
            photoUrl: resolveUserPhotoUrl(senderUser.photoUrl),
          },
          text,
        )
        : messageRequestPayload(
          {
            _id: senderId,
            name: senderUser.name,
            photoUrl: resolveUserPhotoUrl(senderUser.photoUrl),
          },
          text,
        ),
      { actorId: String(senderId) },
    ).catch(() => {});

    if (receiverOnline) {
      emitDirectMessage(receiverIdStr, "dm:message", {
        messageId: asIdString(messageId),
        senderId: asIdString(senderId),
        receiverId: receiverIdStr,
        content: text,
        mediaUrl: doc.mediaUrl || null,
        mediaFileName: doc.mediaFileName || "",
        mediaMime: doc.mediaMime || "",
        mediaKind: doc.mediaKind || "",
        status: "delivered",
        timestamp: ts.toISOString(),
      });
    }

    if (redis && redis.status === "ready" && receiverOnline) {
      try {
        await redis.setex(
          `aipc:social:msg:rt:${asIdString(messageId)}`,
          86400,
          JSON.stringify({ status: "delivered", at: ts.getTime() })
        );
      } catch {
        /* non-fatal */
      }
    }

    return res.status(201).json({
      success: true,
      data: {
        _id: asIdString(messageId),
        sender: asIdString(senderId),
        receiver: receiverIdStr,
        text,
        mediaUrl: doc.mediaUrl || "",
        mediaFileName: doc.mediaFileName || "",
        mediaMime: doc.mediaMime || "",
        mediaKind: doc.mediaKind || "",
        status,
        createdAt: ts.toISOString(),
        timestamp: ts.toISOString(),
      },
    });
  } catch (err) {
    console.error("[sendMessage]", err?.message || err);
    return res.status(500).json({ success: false, message: "Failed to send message." });
  }
}

/**
 * PATCH /social/messages/:userId/read
 */
export async function markThreadRead(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const peerId = req.params?.userId;

    if (!myId || !mongoose.Types.ObjectId.isValid(String(myId))) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }
    if (!peerId || !mongoose.Types.ObjectId.isValid(String(peerId))) {
      return res.status(400).json({ success: false, message: "Invalid userId." });
    }

    const me = await User.findById(myId).select("privacy.readReceipts").lean();
    if (me?.privacy?.readReceipts === false) {
      return res.json({ success: true, updated: 0, skipped: "readReceiptsOff" });
    }

    const peerObjId = new mongoose.Types.ObjectId(String(peerId));
    const myObjId = new mongoose.Types.ObjectId(String(myId));

    const update = await Message.updateMany(
      {
        sender: peerObjId,
        receiver: myObjId,
        status: { $ne: "seen" },
      },
      { $set: { status: "seen" } }
    );

    const updated = Number(update?.modifiedCount || 0);
    if (updated > 0) {
      invalidateInboxCache(myId, peerId);
      emitDirectMessage(String(peerId), "dm:read", {
        readerId: String(myId),
        at: new Date().toISOString(),
      });
    }

    return res.json({
      success: true,
      updated,
    });
  } catch (err) {
    console.error("[markThreadRead]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not mark thread as read." });
  }
}

/**
 * DELETE /social/messages/:userId
 * Soft-hide a conversation from the inbox (messages are kept).
 */
export async function hideConversation(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const peerId = req.params?.userId;

    if (!myId || !mongoose.Types.ObjectId.isValid(String(myId))) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }
    if (!peerId || !mongoose.Types.ObjectId.isValid(String(peerId))) {
      return res.status(400).json({ success: false, message: "Invalid userId." });
    }
    if (String(peerId) === String(myId)) {
      return res.status(400).json({ success: false, message: "Invalid userId." });
    }

    await User.findByIdAndUpdate(myId, {
      $addToSet: { hiddenDmPeers: new mongoose.Types.ObjectId(String(peerId)) },
    });

    invalidateInboxCache(myId);

    return res.json({ success: true });
  } catch (err) {
    console.error("[hideConversation]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not delete conversation." });
  }
}

async function findParticipantMessage(messageId, userId) {
  if (!mongoose.Types.ObjectId.isValid(String(messageId))) return null;
  const userObjId = new mongoose.Types.ObjectId(String(userId));
  return Message.findOne({
    _id: new mongoose.Types.ObjectId(String(messageId)),
    $or: [{ sender: userObjId }, { receiver: userObjId }],
    timestamp: { $gte: dmRetentionCutoff() },
  }).lean();
}

function peerIdFromMessage(doc, myId) {
  const sid = asIdString(doc.sender?._id || doc.sender);
  const rid = asIdString(doc.receiver?._id || doc.receiver);
  return sid === asIdString(myId) ? rid : sid;
}

function emitDmEvent(peerId, myId, event, payload) {
  emitDirectMessage(peerId, event, payload);
  if (String(peerId) !== String(myId)) {
    emitDirectMessage(myId, event, { ...payload, self: true });
  }
}

/**
 * PATCH /social/messages/item/:messageId/delete-for-me
 */
export async function deleteMessageForMe(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const messageId = req.params?.messageId;
    if (!myId) return res.status(401).json({ success: false, message: "Not authorized." });

    const doc = await findParticipantMessage(messageId, myId);
    if (!doc) return res.status(404).json({ success: false, message: "Message not found." });

    const myObjId = new mongoose.Types.ObjectId(String(myId));
    await Message.updateOne(
      { _id: doc._id },
      { $addToSet: { deletedFor: myObjId } },
    );

    const peerId = peerIdFromMessage(doc, myId);
    emitDirectMessage(myId, "dm:message-deleted", {
      messageId: asIdString(doc._id),
      forAll: false,
      peerId: asIdString(peerId),
    });

    return res.json({ success: true, messageId: asIdString(doc._id) });
  } catch (err) {
    console.error("[deleteMessageForMe]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not delete message." });
  }
}

/**
 * DELETE /social/messages/item/:messageId/for-all
 */
export async function deleteMessageForAll(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const messageId = req.params?.messageId;
    if (!myId) return res.status(401).json({ success: false, message: "Not authorized." });

    const doc = await findParticipantMessage(messageId, myId);
    if (!doc) return res.status(404).json({ success: false, message: "Message not found." });
    if (asIdString(doc.sender) !== asIdString(myId)) {
      return res.status(403).json({ success: false, message: "Only the sender can delete for everyone." });
    }
    if (doc.deletedForAll) {
      return res.json({ success: true, messageId: asIdString(doc._id), alreadyDeleted: true });
    }

    const sentAt = new Date(doc.timestamp || doc._id?.getTimestamp?.() || Date.now()).getTime();
    if (Date.now() - sentAt > DM_DELETE_ALL_WINDOW_MS) {
      return res.status(400).json({
        success: false,
        message: "Delete for everyone is only available within 1 hour of sending.",
      });
    }

    await Message.updateOne(
      { _id: doc._id },
      {
        $set: {
          deletedForAll: true,
          mediaUrl: "",
          mediaFileName: "",
          mediaMime: "",
          mediaKind: "",
        },
      },
    );

    const peerId = peerIdFromMessage(doc, myId);
    emitDmEvent(peerId, myId, "dm:message-deleted", {
      messageId: asIdString(doc._id),
      forAll: true,
      peerId: asIdString(peerId),
    });

    return res.json({ success: true, messageId: asIdString(doc._id) });
  } catch (err) {
    console.error("[deleteMessageForAll]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not delete message." });
  }
}

/**
 * PATCH /social/messages/item/:messageId
 * Body: { text: string }
 */
export async function editMessage(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const messageId = req.params?.messageId;
    const inputText = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!myId) return res.status(401).json({ success: false, message: "Not authorized." });
    if (!inputText) return res.status(400).json({ success: false, message: "text is required." });
    if (inputText.length > MAX_PLAINTEXT_LEN) {
      return res.status(400).json({ success: false, message: "text too long." });
    }

    const doc = await findParticipantMessage(messageId, myId);
    if (!doc) return res.status(404).json({ success: false, message: "Message not found." });
    if (asIdString(doc.sender) !== asIdString(myId)) {
      return res.status(403).json({ success: false, message: "Only the sender can edit." });
    }
    if (doc.deletedForAll) {
      return res.status(400).json({ success: false, message: "Cannot edit a deleted message." });
    }
    if (doc.mediaUrl && !inputText) {
      return res.status(400).json({ success: false, message: "Cannot clear media messages." });
    }

    const sentAt = new Date(doc.timestamp || Date.now()).getTime();
    if (Date.now() - sentAt > DM_EDIT_WINDOW_MS) {
      return res.status(400).json({
        success: false,
        message: "Edit is only available within 15 minutes of sending.",
      });
    }

    const gz = await gzipAsync(Buffer.from(inputText, "utf8"));
    const editedAt = new Date();
    await Message.updateOne(
      { _id: doc._id },
      {
        $set: {
          content: gz.toString("base64"),
          contentEncoding: "gzip-base64",
          editedAt,
        },
      },
    );

    const peerId = peerIdFromMessage(doc, myId);
    emitDmEvent(peerId, myId, "dm:message-edited", {
      messageId: asIdString(doc._id),
      text: inputText,
      editedAt: editedAt.toISOString(),
      peerId: asIdString(peerId),
    });

    return res.json({
      success: true,
      data: {
        _id: asIdString(doc._id),
        text: inputText,
        editedAt: editedAt.toISOString(),
      },
    });
  } catch (err) {
    console.error("[editMessage]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not edit message." });
  }
}

/**
 * PUT /social/messages/:userId/pin
 * Body: { messageId: string }
 */
export async function pinMessage(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const peerId = req.params?.userId;
    const messageId = String(req.body?.messageId || "").trim();
    if (!myId) return res.status(401).json({ success: false, message: "Not authorized." });
    if (!peerId || !mongoose.Types.ObjectId.isValid(String(peerId))) {
      return res.status(400).json({ success: false, message: "Invalid userId." });
    }
    if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
      return res.status(400).json({ success: false, message: "messageId is required." });
    }

    const doc = await findParticipantMessage(messageId, myId);
    if (!doc) return res.status(404).json({ success: false, message: "Message not found." });
    if (peerIdFromMessage(doc, myId) !== asIdString(peerId)) {
      return res.status(400).json({ success: false, message: "Message is not in this chat." });
    }

    const pinnedAt = new Date();
    await User.findByIdAndUpdate(myId, {
      $set: {
        [`dmPinnedMessages.${String(peerId)}`]: { messageId, pinnedAt },
      },
    });

    emitDirectMessage(myId, "dm:message-pinned", {
      peerId: asIdString(peerId),
      messageId,
      pinnedAt: pinnedAt.toISOString(),
    });

    return res.json({ success: true, messageId, pinnedAt: pinnedAt.toISOString() });
  } catch (err) {
    console.error("[pinMessage]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not pin message." });
  }
}

/**
 * DELETE /social/messages/:userId/pin
 */
export async function unpinMessage(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const peerId = req.params?.userId;
    if (!myId) return res.status(401).json({ success: false, message: "Not authorized." });
    if (!peerId || !mongoose.Types.ObjectId.isValid(String(peerId))) {
      return res.status(400).json({ success: false, message: "Invalid userId." });
    }

    await User.findByIdAndUpdate(myId, {
      $unset: { [`dmPinnedMessages.${String(peerId)}`]: "" },
    });

    emitDirectMessage(myId, "dm:message-pinned", {
      peerId: asIdString(peerId),
      messageId: null,
    });

    return res.json({ success: true });
  } catch (err) {
    console.error("[unpinMessage]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not unpin message." });
  }
}

/**
 * POST /social/messages/:userId/restrict
 * Body: { duration: '24h' | '1w' | '1m' | '3m' }
 */
export async function restrictMessaging(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const peerId = req.params?.userId;
    if (!myId) return res.status(401).json({ success: false, message: "Not authorized." });
    if (!peerId || !mongoose.Types.ObjectId.isValid(String(peerId))) {
      return res.status(400).json({ success: false, message: "Invalid userId." });
    }
    if (String(peerId) === String(myId)) {
      return res.status(400).json({ success: false, message: "Invalid target." });
    }

    const parsed = parseRestrictDuration(req.body?.duration);
    if (!parsed) {
      return res.status(400).json({ success: false, message: "Invalid duration." });
    }

    const peer = await User.findById(peerId).select("_id").lean();
    if (!peer) return res.status(404).json({ success: false, message: "User not found." });

    const expiresAt = new Date(Date.now() + parsed.ms);
    const row = await MessageRestriction.findOneAndUpdate(
      {
        restrictor: new mongoose.Types.ObjectId(String(myId)),
        restricted: new mongoose.Types.ObjectId(String(peerId)),
      },
      {
        $set: { expiresAt, durationKey: parsed.key },
        $setOnInsert: {
          restrictor: new mongoose.Types.ObjectId(String(myId)),
          restricted: new mongoose.Types.ObjectId(String(peerId)),
        },
      },
      { upsert: true, new: true }
    );

    return res.json({ success: true, data: serializeRestriction(row) });
  } catch (err) {
    console.error("[restrictMessaging]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not restrict messaging." });
  }
}

/**
 * DELETE /social/messages/:userId/restrict
 */
export async function unrestrictMessaging(req, res) {
  try {
    const myId = req.user?._id ?? req.user?.id;
    const peerId = req.params?.userId;
    if (!myId) return res.status(401).json({ success: false, message: "Not authorized." });
    if (!peerId || !mongoose.Types.ObjectId.isValid(String(peerId))) {
      return res.status(400).json({ success: false, message: "Invalid userId." });
    }

    await MessageRestriction.deleteOne({
      restrictor: new mongoose.Types.ObjectId(String(myId)),
      restricted: new mongoose.Types.ObjectId(String(peerId)),
    });

    return res.json({ success: true });
  } catch (err) {
    console.error("[unrestrictMessaging]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not remove restriction." });
  }
}
