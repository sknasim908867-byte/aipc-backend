import mongoose from "mongoose";
import GroupMessage from "../models/GroupMessage.js";
import StudyGroup from "../models/StudyGroup.js";
import User from "../models/userModel.js";
import { publishLiveEvent } from "../services/liveSocketBridge.js";

const DEFAULT_AVATAR = "https://aipcportal.in/assets/default-avatar.png";

function toObjectId(value) {
  try {
    return new mongoose.Types.ObjectId(String(value));
  } catch {
    return null;
  }
}

function buildUserSnapshot(user) {
  return {
    _id: user?._id,
    name: String(user?.name || "Student").trim() || "Student",
    photoUrl: user?.photoUrl || DEFAULT_AVATAR,
    userId: user?.userId || "",
  };
}

function mapDateMapToObject(value) {
  if (!value) return {};
  if (value instanceof Map) {
    return Object.fromEntries(
      Array.from(value.entries()).map(([key, date]) => [String(key), date ? new Date(date).toISOString() : null])
    );
  }

  if (typeof value !== "object") return {};

  return Object.fromEntries(
    Object.entries(value).map(([key, date]) => [String(key), date ? new Date(date).toISOString() : null])
  );
}

function serializeMessage(message) {
  if (!message) return null;

  const raw =
    typeof message.toObject === "function"
      ? message.toObject({ flattenMaps: true })
      : message;

  return {
    _id: raw?._id ? String(raw._id) : "",
    groupId: raw?.groupId ? String(raw.groupId) : undefined,
    sender: raw?.sender
      ? {
          ...raw.sender,
          _id: raw.sender?._id ? String(raw.sender._id) : raw.sender?._id,
        }
      : null,
    text: raw?.text || "",
    createdAt: raw?.createdAt || null,
    isPinned: !!raw?.isPinned,
    clientTempId: raw?.clientTempId || "",
    connectedRecipientIds: Array.isArray(raw?.connectedRecipientIds)
      ? raw.connectedRecipientIds.map((id) => String(id))
      : [],
    deliveredTo: mapDateMapToObject(raw?.deliveredTo),
    readBy: mapDateMapToObject(raw?.readBy),
    deleteEligibleAt: raw?.deleteEligibleAt || null,
    archiveStatus: raw?.archiveStatus || "active",
    archiveKey: raw?.archiveKey || "",
    archivedAt: raw?.archivedAt || null,
  };
}

function buildLastMessageSnapshot(message) {
  return {
    _id: message?._id,
    sender: message?.sender || null,
    text: String(message?.text || ""),
    createdAt: message?.createdAt || new Date(),
    isPinned: !!message?.isPinned,
    clientTempId: String(message?.clientTempId || ""),
  };
}

function buildReceiptMapUpdate(field, userId, now) {
  return {
    [`${field}.${String(userId)}`]: now,
  };
}

function shouldMarkDeleteEligible(message, groupMemberIds) {
  if (!message) return false;

  const connectedIds = Array.isArray(message.connectedRecipientIds)
    ? message.connectedRecipientIds.map((id) => String(id))
    : [];

  if (!connectedIds.length) return false;

  const memberSet = new Set((groupMemberIds || []).map((id) => String(id)));
  const activeRecipients = connectedIds.filter((id) => memberSet.has(String(id)));
  if (!activeRecipients.length) return false;

  const readBy = message.readBy instanceof Map
    ? Object.fromEntries(message.readBy.entries())
    : message.readBy || {};
  const deliveredTo = message.deliveredTo instanceof Map
    ? Object.fromEntries(message.deliveredTo.entries())
    : message.deliveredTo || {};

  return activeRecipients.every((id) => readBy[id] || deliveredTo[id]);
}

function normalizeLegacyMessage(message, groupId) {
  if (!message) return null;
  return {
    _id: message?._id ? String(message._id) : "",
    groupId: String(groupId),
    sender: message?.sender
      ? {
          ...message.sender,
          _id: message.sender?._id ? String(message.sender._id) : message.sender?._id,
        }
      : null,
    text: message?.text || "",
    createdAt: message?.createdAt || null,
    isPinned: !!message?.isPinned,
    clientTempId: String(message?.clientTempId || ""),
    connectedRecipientIds: [],
    deliveredTo: {},
    readBy: {},
    deleteEligibleAt: null,
    archiveStatus: "active",
    archiveKey: "",
    archivedAt: null,
  };
}

function normalizeGroup(group, currentUserId) {
  const memberIds = Array.isArray(group.memberIds) ? group.memberIds : [];
  const memberSnapshots = Array.isArray(group.memberSnapshots) ? group.memberSnapshots : [];
  const memberCount = Math.max(memberIds.length, memberSnapshots.length);
  const isMember = memberIds.some((id) => String(id) === String(currentUserId));

  return {
    _id: String(group._id),
    name: group.name,
    createdBy: group.createdBy,
    members: memberSnapshots,
    memberCount,
    onlineCount: 0,
    isMember,
    pinnedMessage: group.pinnedMessage || null,
    lastMessage: group.lastMessage || null,
    updatedAt: group.updatedAt,
    createdAt: group.createdAt,
  };
}

export const listGroups = async (req, res) => {
  try {
    const groups = await StudyGroup.find({})
      .sort({ updatedAt: -1 })
      .limit(100)
      .lean();

    return res.json({
      success: true,
      data: groups.map((group) => normalizeGroup(group, req.user._id || req.user.id)),
    });
  } catch (err) {
    console.error("StudyGroup list error:", err);
    return res.status(500).json({ success: false, message: "Could not load groups." });
  }
};

export const createGroup = async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    if (name.length < 3) {
      return res.status(400).json({ success: false, message: "Group name must be at least 3 characters." });
    }

    const user = await User.findById(req.user._id || req.user.id)
      .select("name photoUrl userId")
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const snapshot = buildUserSnapshot(user);

    const group = await StudyGroup.create({
      name,
      createdBy: snapshot,
      memberIds: [user._id],
      memberSnapshots: [snapshot],
      messages: [],
    });

    return res.status(201).json({
      success: true,
      data: normalizeGroup(group.toObject(), user._id),
    });
  } catch (err) {
    console.error("StudyGroup create error:", err);
    return res.status(500).json({ success: false, message: "Could not create group." });
  }
};

export const joinGroup = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }

    const user = await User.findById(req.user._id || req.user.id)
      .select("name photoUrl userId")
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const snapshot = buildUserSnapshot(user);

    const group = await StudyGroup.findByIdAndUpdate(
      groupId,
      {
        $addToSet: {
          memberIds: user._id,
          memberSnapshots: snapshot,
        },
      },
      { new: true }
    ).lean();

    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    return res.json({ success: true, data: normalizeGroup(group, user._id) });
  } catch (err) {
    console.error("StudyGroup join error:", err);
    return res.status(500).json({ success: false, message: "Could not join group." });
  }
};

export const leaveGroup = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const userId = req.user._id || req.user.id;
    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }

    const group = await StudyGroup.findByIdAndUpdate(
      groupId,
      {
        $pull: {
          memberIds: userId,
          memberSnapshots: { _id: userId },
        },
      },
      { new: true }
    ).lean();

    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    return res.json({ success: true, data: normalizeGroup(group, userId) });
  } catch (err) {
    console.error("StudyGroup leave error:", err);
    return res.status(500).json({ success: false, message: "Could not leave group." });
  }
};

export const getGroupMessages = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const skip = (page - 1) * limit;

    const group = await StudyGroup.findById(groupId)
      .select("messages memberIds")
      .lean();

    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const isMember = (group.memberIds || []).some((id) => String(id) === String(req.user._id || req.user.id));
    if (!isMember) {
      return res.status(403).json({ success: false, message: "Join the group to view messages." });
    }

    const [total, data] = await Promise.all([
      GroupMessage.countDocuments({ groupId }),
      GroupMessage.find({ groupId })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    if (total > 0 || data.length > 0) {
      return res.json({
        success: true,
        data: data.map((message) => serializeMessage(message)),
        hasMore: skip + data.length < total,
      });
    }

    const legacyMessages = Array.isArray(group.messages) ? group.messages : [];
    const legacyTotal = legacyMessages.length;
    const legacyData = legacyMessages
      .slice(Math.max(0, legacyTotal - skip - limit), legacyTotal - skip)
      .reverse()
      .map((message) => normalizeLegacyMessage(message, groupId))
      .filter(Boolean);

    return res.json({
      success: true,
      data: legacyData,
      hasMore: skip + legacyData.length < legacyTotal,
    });
  } catch (err) {
    console.error("StudyGroup get messages error:", err);
    return res.status(500).json({ success: false, message: "Could not load messages." });
  }
};

export const postGroupMessage = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const userId = req.user._id || req.user.id;
    const text = String(req.body?.text || "").trim();
    const clientTempId = String(req.body?.clientTempId || "").trim().slice(0, 80);

    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }
    if (!text) {
      return res.status(400).json({ success: false, message: "Message text is required." });
    }

    const user = await User.findById(userId)
      .select("name photoUrl userId")
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const group = await StudyGroup.findById(groupId).select("memberIds").lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const isMember = (group.memberIds || []).some((id) => String(id) === String(userId));
    if (!isMember) {
      return res.status(403).json({ success: false, message: "Join the group to send messages." });
    }

    const created = await GroupMessage.create({
      groupId,
      sender: buildUserSnapshot(user),
      text: text.slice(0, 1000),
      createdAt: new Date(),
      isPinned: false,
      clientTempId,
    });

    await StudyGroup.updateOne(
      { _id: groupId },
      {
        $set: {
          lastMessage: buildLastMessageSnapshot(created),
          updatedAt: new Date(),
        },
      }
    );

    const payload = serializeMessage(created);

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:message",
      data: payload,
    }).catch(() => {});

    return res.status(201).json({ success: true, data: payload });
  } catch (err) {
    console.error("StudyGroup post message error:", err);
    return res.status(500).json({ success: false, message: "Could not send message." });
  }
};

async function updateGroupMessageReceipt({ groupId, messageId, userId, receiptField }) {
  const gid = toObjectId(groupId);
  const mid = toObjectId(messageId);
  const uid = toObjectId(userId);

  if (!gid || !mid || !uid) {
    return { status: 400, body: { success: false, message: "Invalid message or group id." } };
  }

  const group = await StudyGroup.findOne({ _id: gid, memberIds: uid })
    .select("memberIds")
    .lean();

  if (!group) {
    return { status: 403, body: { success: false, message: "Join the group first." } };
  }

  const now = new Date();
  const updated = await GroupMessage.findOneAndUpdate(
    { _id: mid, groupId: gid },
    {
      $set: buildReceiptMapUpdate(receiptField, uid, now),
    },
    { new: true }
  );

  if (!updated) {
    return { status: 404, body: { success: false, message: "Message not found." } };
  }

  if (!updated.deleteEligibleAt && shouldMarkDeleteEligible(updated, group.memberIds)) {
    updated.deleteEligibleAt = now;
    await updated.save();
  }

  return {
    status: 200,
    body: {
      success: true,
      data: serializeMessage(updated),
    },
  };
}

export const markGroupMessageDelivered = async (req, res) => {
  try {
    const result = await updateGroupMessageReceipt({
      groupId: req.params?.id,
      messageId: req.params?.messageId,
      userId: req.user._id || req.user.id,
      receiptField: "deliveredTo",
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("StudyGroup delivered receipt error:", err);
    return res.status(500).json({ success: false, message: "Could not update delivery receipt." });
  }
};

export const markGroupMessageRead = async (req, res) => {
  try {
    const result = await updateGroupMessageReceipt({
      groupId: req.params?.id,
      messageId: req.params?.messageId,
      userId: req.user._id || req.user.id,
      receiptField: "readBy",
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("StudyGroup read receipt error:", err);
    return res.status(500).json({ success: false, message: "Could not update read receipt." });
  }
};
