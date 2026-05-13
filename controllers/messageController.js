import mongoose from "mongoose";
import { gzip, gunzip } from "zlib";
import { promisify } from "util";
import User from "../models/userModel.js";
import Message from "../models/Message.js";
import { enqueueDirectMessage } from "../services/directMessageQueue.js";
import { emitDirectMessage, presenceKey } from "../socket/socialMessagingSocket.js";
import redis from "../config/redis.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const MAX_PLAINTEXT_LEN = 16_384;
const DEFAULT_THREAD_LIMIT = 30;
const MAX_THREAD_LIMIT = 100;

const asIdString = (v) => String(v ?? "");

const hasUserId = (arr, userId) => {
  if (!Array.isArray(arr)) return false;
  const target = asIdString(userId);
  return arr.some((id) => asIdString(id) === target);
};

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
    text,
    mediaUrl: doc.mediaUrl || "",
    status: doc.status || "sent",
    createdAt: createdAt.toISOString(),
    timestamp: createdAt.toISOString(),
  };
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

    const myObjId = new mongoose.Types.ObjectId(String(myId));

    const convoRows = await Message.aggregate([
      {
        $match: {
          $or: [{ sender: myObjId }, { receiver: myObjId }],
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
      .select("name photoUrl userId")
      .lean();

    const userMap = new Map(
      peerUsers.map((u) => [asIdString(u._id), u])
    );

    const data = [];
    for (const row of convoRows) {
      const peerId = asIdString(row?._id);
      const user = userMap.get(peerId);
      if (!user) continue;

      const lastMessage = await toClientMessage(row.lastMessageDoc);
      data.push({
        user: {
          _id: peerId,
          name: user.name || "User",
          userId: user.userId || "",
          photoUrl: user.photoUrl || "",
        },
        lastMessage,
        unreadCount: Number(row.unreadCount || 0),
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : new Date().toISOString(),
      });
    }

    return res.json({ success: true, data });
  } catch (err) {
    console.error("[getConversations]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not load conversations." });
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
    if (!peerId || !mongoose.Types.ObjectId.isValid(String(peerId))) {
      return res.status(400).json({ success: false, message: "Invalid userId." });
    }

    const page = Math.max(1, normalizeQueryInt(req.query?.page, 1));
    const limit = Math.min(
      MAX_THREAD_LIMIT,
      Math.max(1, normalizeQueryInt(req.query?.limit, DEFAULT_THREAD_LIMIT))
    );
    const skip = (page - 1) * limit;

    const myObjId = new mongoose.Types.ObjectId(String(myId));
    const peerObjId = new mongoose.Types.ObjectId(String(peerId));

    const filter = {
      $or: [
        { sender: myObjId, receiver: peerObjId },
        { sender: peerObjId, receiver: myObjId },
      ],
    };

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

    const data = await Promise.all(rows.map((row) => toClientMessage(row)));
    const hasMore = skip + rows.length < total;

    return res.json({ success: true, data, hasMore });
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

    if (!receiverId || typeof receiverId !== "string") {
      return res.status(400).json({ success: false, message: "receiverId is required." });
    }
    if (!mongoose.Types.ObjectId.isValid(receiverId)) {
      return res.status(400).json({ success: false, message: "Invalid receiverId." });
    }
    if (String(receiverId) === String(senderId)) {
      return res.status(400).json({ success: false, message: "Cannot message yourself." });
    }

    const text = String(inputText || "").trim();
    if (!text.length) {
      return res.status(400).json({ success: false, message: "text is required." });
    }
    if (text.length > MAX_PLAINTEXT_LEN) {
      return res.status(400).json({ success: false, message: "text too long." });
    }

    const [senderUser, receiverUser] = await Promise.all([
      User.findById(senderId).select("following blockedUsers").lean(),
      User.findById(receiverId).select("following blockedUsers").lean(),
    ]);

    if (!senderUser) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }
    if (!receiverUser) {
      return res.status(404).json({ success: false, message: "Receiver not found." });
    }

    const senderBlockedReceiver = hasUserId(senderUser.blockedUsers, receiverId);
    const receiverBlockedSender = hasUserId(receiverUser.blockedUsers, senderId);
    if (senderBlockedReceiver || receiverBlockedSender) {
      return res.status(403).json({ success: false, message: "Action not allowed." });
    }

    const senderFollowsReceiver = hasUserId(senderUser.following, receiverId);
    const receiverFollowsSender = hasUserId(receiverUser.following, senderId);
    if (!senderFollowsReceiver || !receiverFollowsSender) {
      return res.status(403).json({
        success: false,
        message: "Both users must follow each other to message.",
      });
    }

    const messageId = new mongoose.Types.ObjectId();
    const ts = new Date();
    const gz = await gzipAsync(Buffer.from(text, "utf8"));
    const contentStored = gz.toString("base64");

    let receiverOnline = false;
    if (redis && redis.status === "ready") {
      try {
        const n = await redis.exists(presenceKey(receiverId));
        receiverOnline = n === 1;
      } catch {
        receiverOnline = false;
      }
    }

    const status = receiverOnline ? "delivered" : "sent";

    const doc = {
      _id: messageId,
      sender: new mongoose.Types.ObjectId(String(senderId)),
      receiver: new mongoose.Types.ObjectId(receiverId),
      content: contentStored,
      contentEncoding: "gzip-base64",
      mediaUrl: typeof mediaUrl === "string" ? mediaUrl.trim().slice(0, 2048) : "",
      status,
      timestamp: ts,
    };

    await enqueueDirectMessage(doc);

    if (receiverOnline) {
      emitDirectMessage(receiverId, "dm:message", {
        messageId: asIdString(messageId),
        senderId: asIdString(senderId),
        receiverId: asIdString(receiverId),
        content: text,
        mediaUrl: doc.mediaUrl || null,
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
        receiver: asIdString(receiverId),
        text,
        mediaUrl: doc.mediaUrl || "",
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

    const update = await Message.updateMany(
      {
        sender: new mongoose.Types.ObjectId(String(peerId)),
        receiver: new mongoose.Types.ObjectId(String(myId)),
        status: { $ne: "seen" },
      },
      { $set: { status: "seen" } }
    );

    return res.json({
      success: true,
      updated: Number(update?.modifiedCount || 0),
    });
  } catch (err) {
    console.error("[markThreadRead]", err?.message || err);
    return res.status(500).json({ success: false, message: "Could not mark thread as read." });
  }
}
