import fs from "fs";
import mongoose from "mongoose";
import sharp from "sharp";
import GroupMessage from "../models/GroupMessage.js";
import StudyGroup from "../models/StudyGroup.js";
import QuestionBank from "../models/QuestionBank.js";
import User from "../models/userModel.js";
import { publishLiveEvent } from "../services/liveSocketBridge.js";
import { groupLiveExamPayload } from "../services/engagementPushService.js";
import { sendPushToUser, userAllowsNotificationPush } from "../services/pushNotification.js";
import { uploadGzippedToR2, deleteFromR2, isR2Url } from "../config/storage.js";

const ALLOWED_IMAGE_MIMES = ["image/jpeg", "image/jpg", "image/png", "image/webp"];

function isClientPreCompressed(req) {
  return String(req.headers["x-client-compressed"] || "").trim() === "1";
}

function cleanTemp(filePath) {
  if (filePath) fs.unlink(filePath, () => {});
}

async function verifyMagicBytes(filePath, declaredMime) {
  const fd = await fs.promises.open(filePath, "r");
  const header = Buffer.alloc(12);
  await fd.read(header, 0, 12, 0);
  await fd.close();

  const isJpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  const isPng = header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47;
  const isWebp = header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46
    && header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50;

  if ((declaredMime === "image/jpeg" || declaredMime === "image/jpg") && isJpeg) return true;
  if (declaredMime === "image/png" && isPng) return true;
  if (declaredMime === "image/webp" && isWebp) return true;
  return false;
}

const DEFAULT_AVATAR = "https://aipcportal.in/assets/default-avatar.png";

/** Lean payload for GET /groups/:id — avoids loading full Mongo docs under memory pressure. */
const GROUP_DETAIL_SELECT =
  "_id name description photoUrl createdBy memberIds memberSnapshots adminIds subAdminIds settings pinnedMessage lastMessage updatedAt createdAt";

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
    mutedUntil: user?.mutedUntil || null,
  };
}

function displayName(userOrSnap) {
  return String(userOrSnap?.name || "Someone").trim() || "Someone";
}

function getGroupSettings(group) {
  const settings = group?.settings || {};
  return {
    adminOnly: !!settings.adminOnly,
    slowModeMs: Math.max(0, Number(settings.slowModeMs) || 0),
  };
}

function getMemberMutedUntil(group, userId) {
  const snap = (group?.memberSnapshots || []).find((m) => String(m._id) === String(userId));
  if (!snap?.mutedUntil) return null;
  const d = new Date(snap.mutedUntil);
  return Number.isNaN(d.getTime()) ? null : d;
}

function enforceGroupSendPolicy(group, userId) {
  const { adminOnly } = getGroupSettings(group);
  if (adminOnly && !canAdminGroup(group, userId)) {
    return { ok: false, status: 403, message: "Only admins can send messages in this group." };
  }
  const mutedUntil = getMemberMutedUntil(group, userId);
  if (mutedUntil && mutedUntil.getTime() > Date.now()) {
    return { ok: false, status: 403, message: "You are muted in this group." };
  }
  return { ok: true };
}

async function enforceSlowMode(group, userId) {
  const { slowModeMs } = getGroupSettings(group);
  if (!slowModeMs || canAdminGroup(group, userId)) {
    return { ok: true };
  }
  const gid = toObjectId(group?._id);
  const uid = toObjectId(userId);
  if (!gid || !uid) return { ok: true };

  const last = await GroupMessage.findOne({
    groupId: gid,
    "sender._id": uid,
    messageType: { $in: ["text", "poll", "group_exam"] },
  })
    .sort({ createdAt: -1 })
    .select("createdAt")
    .lean();

  if (!last?.createdAt) return { ok: true };

  const elapsed = Date.now() - new Date(last.createdAt).getTime();
  if (elapsed < slowModeMs) {
    const waitSec = Math.ceil((slowModeMs - elapsed) / 1000);
    return {
      ok: false,
      status: 429,
      message: `Slow mode: wait ${waitSec}s before sending again.`,
    };
  }
  return { ok: true };
}

function buildSystemSender(groupId) {
  const gid = toObjectId(groupId);
  return {
    _id: gid || new mongoose.Types.ObjectId(),
    name: "System",
    photoUrl: "",
    userId: "",
    mutedUntil: null,
  };
}

async function createAndEmitSystemMessage(groupId, systemData) {
  const gid = toObjectId(groupId);
  const text = String(systemData?.text || "").trim().slice(0, 1000);
  if (!gid || !text) return null;

  const created = await GroupMessage.create({
    groupId: gid,
    sender: buildSystemSender(gid),
    messageType: "system",
    systemData: {
      text,
      event: String(systemData?.event || "").slice(0, 64),
      actorId: systemData?.actorId ? String(systemData.actorId) : "",
      actorName: String(systemData?.actorName || "").slice(0, 100),
      targetId: systemData?.targetId ? String(systemData.targetId) : "",
      targetName: String(systemData?.targetName || "").slice(0, 100),
    },
    text,
    createdAt: new Date(),
    isPinned: false,
  });

  await StudyGroup.updateOne(
    { _id: gid },
    {
      $set: {
        lastMessage: buildLastMessageSnapshot(created),
        updatedAt: new Date(),
      },
    },
  );

  const payload = serializeMessage(created);
  publishLiveEvent({
    room: `group:${String(gid)}`,
    event: "group:message",
    data: payload,
  }).catch(() => {});

  return created;
}

const GROUP_SEND_SELECT = "createdBy memberIds memberSnapshots adminIds subAdminIds settings";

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

function serializePoll(poll) {
  if (!poll) return null;
  const options = Array.isArray(poll.options) ? poll.options : [];
  return {
    question: poll.question || "",
    options: options.map((opt) => ({
      text: opt.text || "",
      voterIds: (opt.voterIds || []).map((id) => String(id)),
      voteCount: (opt.voterIds || []).length,
    })),
    allowMultiple: !!poll.allowMultiple,
    closed: !!poll.closed,
  };
}

function serializeExamChallenge(data) {
  if (!data) return null;
  return {
    examId: data.examId ? String(data.examId) : "",
    examSourceType: data.examSourceType || "QuestionBank",
    title: data.title || "",
    durationMinutes: Number(data.durationMinutes) || 0,
    releaseTime: data.releaseTime ? new Date(data.releaseTime).toISOString() : null,
    totalQuestions: Number(data.totalQuestions) || 0,
    questionBankId: data.questionBankId ? String(data.questionBankId) : "",
  };
}

function getMemberRole(group, userId) {
  const uid = String(userId || "");
  if (!uid) return "member";
  if (String(group?.createdBy?._id || group?.createdBy) === uid) return "owner";
  if ((group?.adminIds || []).some((id) => String(id) === uid)) return "admin";
  if ((group?.subAdminIds || []).some((id) => String(id) === uid)) return "subadmin";
  return "member";
}

function canAdminGroup(group, userId) {
  const role = getMemberRole(group, userId);
  return role === "owner" || role === "admin";
}

function canModerateGroup(group, userId) {
  const role = getMemberRole(group, userId);
  return role === "owner" || role === "admin" || role === "subadmin";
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
    messageType: raw?.messageType || "text",
    systemData: raw?.systemData
      ? {
          text: raw.systemData.text || "",
          event: raw.systemData.event || "",
          actorId: raw.systemData.actorId || "",
          actorName: raw.systemData.actorName || "",
          targetId: raw.systemData.targetId || "",
          targetName: raw.systemData.targetName || "",
        }
      : null,
    poll: serializePoll(raw?.poll),
    examChallengeData: serializeExamChallenge(raw?.examChallengeData),
    text: raw?.text || "",
    mediaUrl: raw?.mediaUrl || "",
    mediaFileName: raw?.mediaFileName || "",
    mediaMime: raw?.mediaMime || "",
    mediaKind: raw?.mediaKind || "",
    createdAt: raw?.createdAt || null,
    isDeleted: !!raw?.isDeleted,
    deletedAt: raw?.deletedAt ? new Date(raw.deletedAt).toISOString() : null,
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
    mediaUrl: message?.mediaUrl || "",
    mediaFileName: message?.mediaFileName || "",
    mediaMime: message?.mediaMime || "",
    mediaKind: message?.mediaKind || "",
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
    messageType: message?.messageType || "text",
    systemData: message?.systemData || null,
    poll: serializePoll(message?.poll),
    examChallengeData: serializeExamChallenge(message?.examChallengeData),
    sender: message?.sender
      ? {
          ...message.sender,
          _id: message.sender?._id ? String(message.sender._id) : message.sender?._id,
        }
      : null,
    text: message?.text || "",
    mediaUrl: message?.mediaUrl || "",
    mediaFileName: message?.mediaFileName || "",
    mediaMime: message?.mediaMime || "",
    mediaKind: message?.mediaKind || "",
    createdAt: message?.createdAt || null,
    isDeleted: !!message?.isDeleted,
    deletedAt: message?.deletedAt || null,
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
  const myRole = getMemberRole(group, currentUserId);

  return {
    _id: String(group._id),
    name: group.name,
    description: group.description || "",
    photoUrl: group.photoUrl || "",
    createdBy: group.createdBy,
    members: memberSnapshots.map((member) => ({
      ...member,
      _id: member?._id ? String(member._id) : member?._id,
      role: getMemberRole(group, member._id),
      mutedUntil: member?.mutedUntil ? new Date(member.mutedUntil).toISOString() : null,
    })),
    settings: getGroupSettings(group),
    memberCount,
    myRole,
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
      .select("_id name description photoUrl settings memberIds createdBy updatedAt")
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

    const creatorId = String(user._id);
    const requestedIds = Array.isArray(req.body?.memberIds)
      ? req.body.memberIds.map((id) => String(id)).filter(Boolean)
      : [];
    const uniqueIds = [...new Set([creatorId, ...requestedIds])].slice(0, 51);

    const members = await User.find({ _id: { $in: uniqueIds } })
      .select("name photoUrl userId")
      .lean();

    const memberById = new Map(members.map((m) => [String(m._id), m]));
    if (!memberById.has(creatorId)) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const memberIds = uniqueIds
      .filter((id) => memberById.has(id))
      .map((id) => memberById.get(id)._id);
    const memberSnapshots = uniqueIds
      .filter((id) => memberById.has(id))
      .map((id) => buildUserSnapshot(memberById.get(id)));

    const snapshot = buildUserSnapshot(user);

    const group = await StudyGroup.create({
      name,
      createdBy: snapshot,
      memberIds,
      memberSnapshots,
      messages: [],
      settings: { adminOnly: false, slowModeMs: 0 },
    });

    await createAndEmitSystemMessage(group._id, {
      event: "group_created",
      text: `${displayName(user)} created the group "${name}"`,
      actorId: creatorId,
      actorName: displayName(user),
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

    await createAndEmitSystemMessage(groupId, {
      event: "member_joined",
      text: `${displayName(user)} joined the group`,
      actorId: String(user._id),
      actorName: displayName(user),
    });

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

    const leaver = await User.findById(userId).select("name").lean();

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

    await createAndEmitSystemMessage(groupId, {
      event: "member_left",
      text: `${displayName(leaver)} left the group`,
      actorId: String(userId),
      actorName: displayName(leaver),
    });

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
    const messageType = String(req.body?.messageType || "text").trim();
    if (messageType === "system") {
      return res.status(400).json({ success: false, message: "Invalid message type." });
    }
    const inputText = String(req.body?.text || "").trim();
    const mediaUrl = typeof req.body?.mediaUrl === "string" ? req.body.mediaUrl.trim().slice(0, 2048) : "";
    const mediaFileName = typeof req.body?.mediaFileName === "string"
      ? req.body.mediaFileName.trim().slice(0, 260)
      : "";
    const mediaMime = typeof req.body?.mediaMime === "string"
      ? req.body.mediaMime.trim().slice(0, 120)
      : "";
    const mediaKindRaw = typeof req.body?.mediaKind === "string" ? req.body.mediaKind.trim() : "";
    const mediaKind = ["image", "document", "gif"].includes(mediaKindRaw) ? mediaKindRaw : "";
    const clientTempId = String(req.body?.clientTempId || "").trim().slice(0, 80);

    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }

    const user = await User.findById(userId)
      .select("name photoUrl userId")
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const group = await StudyGroup.findById(groupId).select(GROUP_SEND_SELECT).lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const isMember = (group.memberIds || []).some((id) => String(id) === String(userId));
    if (!isMember) {
      return res.status(403).json({ success: false, message: "Join the group to send messages." });
    }

    const sendPolicy = enforceGroupSendPolicy(group, userId);
    if (!sendPolicy.ok) {
      return res.status(sendPolicy.status).json({ success: false, message: sendPolicy.message });
    }

    const slowPolicy = await enforceSlowMode(group, userId);
    if (!slowPolicy.ok) {
      return res.status(slowPolicy.status).json({ success: false, message: slowPolicy.message });
    }

    if (messageType === "poll") {
      const question = String(req.body?.question || inputText || "").trim();
      const rawOptions = Array.isArray(req.body?.options) ? req.body.options : [];
      const options = rawOptions
        .map((opt) => String(opt?.text ?? opt ?? "").trim())
        .filter(Boolean)
        .slice(0, 4);

      if (question.length < 3) {
        return res.status(400).json({ success: false, message: "Poll question must be at least 3 characters." });
      }
      if (options.length < 2) {
        return res.status(400).json({ success: false, message: "Add at least 2 poll options." });
      }

      const created = await GroupMessage.create({
        groupId,
        sender: buildUserSnapshot(user),
        messageType: "poll",
        poll: {
          question: question.slice(0, 300),
          options: options.map((text) => ({ text: text.slice(0, 120), voterIds: [] })),
          allowMultiple: !!req.body?.allowMultiple,
          closed: false,
        },
        text: `📊 ${question.slice(0, 300)}`,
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
    }

    const hasMedia = mediaUrl.length > 0;
    if (hasMedia && !/^https?:\/\//i.test(mediaUrl)) {
      return res.status(400).json({ success: false, message: "Invalid media URL." });
    }
    let text = inputText;
    if (!text.length && !hasMedia) {
      return res.status(400).json({ success: false, message: "Message text or media is required." });
    }
    if (!text.length && hasMedia) {
      text = mediaKind === "document"
        ? `📄 ${mediaFileName || "Document"}`
        : mediaKind === "gif"
          ? "🎬 GIF"
          : "📷 Photo";
    }

    const created = await GroupMessage.create({
      groupId,
      sender: buildUserSnapshot(user),
      messageType: "text",
      text: text.slice(0, 1000),
      mediaUrl: hasMedia ? mediaUrl : "",
      mediaFileName: hasMedia ? mediaFileName : "",
      mediaMime: hasMedia ? mediaMime : "",
      mediaKind: hasMedia ? mediaKind : "",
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

export const getGroupById = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }

    const group = await StudyGroup.findById(groupId).select(GROUP_DETAIL_SELECT).lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    return res.json({
      success: true,
      data: normalizeGroup(group, req.user._id || req.user.id),
    });
  } catch (err) {
    console.error("StudyGroup get error:", err);
    return res.status(500).json({ success: false, message: "Could not load group." });
  }
};

export const updateGroupName = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const userId = req.user._id || req.user.id;
    const name = req.body?.name != null ? String(req.body.name).trim() : null;
    const description = req.body?.description != null ? String(req.body.description).trim().slice(0, 500) : null;
    const photoUrl = req.body?.photoUrl != null ? String(req.body.photoUrl).trim().slice(0, 2048) : null;

    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }

    const group = await StudyGroup.findById(groupId).select("createdBy memberIds adminIds subAdminIds").lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const isMember = (group.memberIds || []).some((id) => String(id) === String(userId));
    if (!isMember) {
      return res.status(403).json({ success: false, message: "Join the group first." });
    }

    const updates = {};
    if (name != null) {
      if (name.length < 3) {
        return res.status(400).json({ success: false, message: "Group name must be at least 3 characters." });
      }
      if (!canAdminGroup(group, userId)) {
        return res.status(403).json({ success: false, message: "Only admins can rename the group." });
      }
      updates.name = name.slice(0, 60);
    }
    if (description != null) {
      if (!canAdminGroup(group, userId)) {
        return res.status(403).json({ success: false, message: "Only admins can edit the description." });
      }
      updates.description = description;
    }
    if (photoUrl != null) {
      if (!canAdminGroup(group, userId)) {
        return res.status(403).json({ success: false, message: "Only admins can change the group photo." });
      }
      updates.photoUrl = photoUrl;
    }

    if (!Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: "Nothing to update." });
    }

    const updated = await StudyGroup.findByIdAndUpdate(
      groupId,
      { $set: updates },
      { new: true },
    ).lean();

    const actor = await User.findById(userId).select("name").lean();
    const actorName = displayName(actor);
    const actorId = String(userId);

    if (updates.name != null) {
      await createAndEmitSystemMessage(groupId, {
        event: "group_name_changed",
        text: `${actorName} changed the group name to "${updates.name}"`,
        actorId,
        actorName,
      });
    }
    if (updates.description != null) {
      await createAndEmitSystemMessage(groupId, {
        event: "group_description_changed",
        text: `${actorName} changed the group description`,
        actorId,
        actorName,
      });
    }
    if (updates.photoUrl != null) {
      await createAndEmitSystemMessage(groupId, {
        event: "group_photo_changed",
        text: `${actorName} changed the group photo`,
        actorId,
        actorName,
      });
    }

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:updated",
      data: { groupId: String(groupId), ...updates },
    }).catch(() => {});

    return res.json({
      success: true,
      data: normalizeGroup(updated, userId),
    });
  } catch (err) {
    console.error("StudyGroup update error:", err);
    return res.status(500).json({ success: false, message: "Could not update group." });
  }
};

export const addGroupMembers = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const userId = req.user._id || req.user.id;
    const requestedIds = Array.isArray(req.body?.memberIds)
      ? req.body.memberIds.map((id) => String(id)).filter(Boolean)
      : [];

    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }
    if (!requestedIds.length) {
      return res.status(400).json({ success: false, message: "Select at least one member." });
    }

    const group = await StudyGroup.findById(groupId)
      .select("createdBy memberIds memberSnapshots adminIds subAdminIds")
      .lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const isMember = (group.memberIds || []).some((id) => String(id) === String(userId));
    if (!isMember) {
      return res.status(403).json({ success: false, message: "Join the group first." });
    }
    if (!canAdminGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Only admins can add members." });
    }

    const existing = new Set((group.memberIds || []).map((id) => String(id)));
    const toAdd = requestedIds.filter((id) => !existing.has(id)).slice(0, 20);
    if (!toAdd.length) {
      return res.status(400).json({ success: false, message: "Selected users are already members." });
    }

    const members = await User.find({ _id: { $in: toAdd } })
      .select("name photoUrl userId")
      .lean();

    const snapshots = members.map((m) => buildUserSnapshot(m));
    const memberIds = members.map((m) => m._id);

    const updated = await StudyGroup.findByIdAndUpdate(
      groupId,
      {
        $push: {
          memberIds: { $each: memberIds },
          memberSnapshots: { $each: snapshots },
        },
      },
      { new: true },
    ).lean();

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:members",
      data: {
        groupId: String(groupId),
        members: snapshots,
      },
    }).catch(() => {});

    const actor = await User.findById(userId).select("name").lean();
    const addedNames = members.map((m) => displayName(m)).join(", ");
    await createAndEmitSystemMessage(groupId, {
      event: "members_added",
      text: `${displayName(actor)} added ${addedNames}`,
      actorId: String(userId),
      actorName: displayName(actor),
    });

    return res.json({
      success: true,
      data: normalizeGroup(updated, userId),
    });
  } catch (err) {
    console.error("StudyGroup add members error:", err);
    return res.status(500).json({ success: false, message: "Could not add members." });
  }
};

export const pinGroupMessage = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const messageId = toObjectId(req.body?.messageId);
    const userId = req.user._id || req.user.id;

    if (!groupId || !messageId) {
      return res.status(400).json({ success: false, message: "Invalid group or message id." });
    }

    const group = await StudyGroup.findOne({ _id: groupId, memberIds: userId })
      .select("createdBy memberIds adminIds subAdminIds")
      .lean();
    if (!group) {
      return res.status(403).json({ success: false, message: "Join the group first." });
    }
    if (!canAdminGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Only admins can pin messages." });
    }

    const message = await GroupMessage.findOne({ _id: messageId, groupId }).lean();
    if (!message) {
      return res.status(404).json({ success: false, message: "Message not found." });
    }

    const pinnedSnapshot = buildLastMessageSnapshot(message);
    await StudyGroup.updateOne(
      { _id: groupId },
      { $set: { pinnedMessage: pinnedSnapshot } },
    );

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:pinned",
      data: { groupId: String(groupId), message: pinnedSnapshot },
    }).catch(() => {});

    return res.json({ success: true, data: pinnedSnapshot });
  } catch (err) {
    console.error("StudyGroup pin error:", err);
    return res.status(500).json({ success: false, message: "Could not pin message." });
  }
};

export const unpinGroupMessage = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const userId = req.user._id || req.user.id;

    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }

    const group = await StudyGroup.findOne({ _id: groupId, memberIds: userId })
      .select("createdBy memberIds adminIds subAdminIds")
      .lean();
    if (!group) {
      return res.status(403).json({ success: false, message: "Join the group first." });
    }
    if (!canAdminGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Only admins can unpin messages." });
    }

    await StudyGroup.updateOne({ _id: groupId }, { $set: { pinnedMessage: null } });

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:pinned",
      data: { groupId: String(groupId), message: null },
    }).catch(() => {});

    return res.json({ success: true, data: null });
  } catch (err) {
    console.error("StudyGroup unpin error:", err);
    return res.status(500).json({ success: false, message: "Could not unpin message." });
  }
};

export const voteGroupPoll = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const messageId = toObjectId(req.params?.messageId);
    const userId = req.user._id || req.user.id;
    const optionIndex = parseInt(req.body?.optionIndex, 10);

    if (!groupId || !messageId || Number.isNaN(optionIndex)) {
      return res.status(400).json({ success: false, message: "Invalid poll vote." });
    }

    const group = await StudyGroup.findOne({ _id: groupId, memberIds: userId }).lean();
    if (!group) {
      return res.status(403).json({ success: false, message: "Join the group first." });
    }

    const message = await GroupMessage.findOne({ _id: messageId, groupId, messageType: "poll" });
    if (!message || !message.poll) {
      return res.status(404).json({ success: false, message: "Poll not found." });
    }
    if (message.poll.closed) {
      return res.status(400).json({ success: false, message: "This poll is closed." });
    }
    if (optionIndex < 0 || optionIndex >= (message.poll.options || []).length) {
      return res.status(400).json({ success: false, message: "Invalid option." });
    }

    const uid = toObjectId(userId);
    const options = message.poll.options || [];
    const alreadyVoted = options.some((opt) =>
      (opt.voterIds || []).some((id) => String(id) === String(userId))
    );

    if (alreadyVoted && !message.poll.allowMultiple) {
      options.forEach((opt) => {
        opt.voterIds = (opt.voterIds || []).filter((id) => String(id) !== String(userId));
      });
    }

    const target = options[optionIndex];
    const hasVotedOnOption = (target.voterIds || []).some((id) => String(id) === String(userId));
    if (!hasVotedOnOption) {
      target.voterIds = [...(target.voterIds || []), uid];
    } else if (message.poll.allowMultiple) {
      target.voterIds = (target.voterIds || []).filter((id) => String(id) !== String(userId));
    }

    message.markModified("poll");
    await message.save();

    const payload = serializeMessage(message);

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:poll:update",
      data: { groupId: String(groupId), messageId: String(messageId), poll: payload.poll },
    }).catch(() => {});

    return res.json({ success: true, data: payload });
  } catch (err) {
    console.error("StudyGroup poll vote error:", err);
    return res.status(500).json({ success: false, message: "Could not record vote." });
  }
};

const DELETED_MESSAGE_TEXT = "This message was deleted";

/**
 * @route DELETE /api/v1/groups/:id/messages/:messageId
 * Soft-delete for everyone (sender or group admin).
 */
export const deleteGroupMessage = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const messageId = toObjectId(req.params?.messageId);
    const userId = req.user._id || req.user.id;

    if (!groupId || !messageId) {
      return res.status(400).json({ success: false, message: "Invalid group or message id." });
    }

    const group = await StudyGroup.findOne({ _id: groupId, memberIds: userId })
      .select(GROUP_SEND_SELECT + " name pinnedMessage")
      .lean();
    if (!group) {
      return res.status(403).json({ success: false, message: "Join the group first." });
    }

    const message = await GroupMessage.findOne({ _id: messageId, groupId });
    if (!message) {
      return res.status(404).json({ success: false, message: "Message not found." });
    }
    if (message.messageType === "system") {
      return res.status(400).json({ success: false, message: "System messages cannot be deleted." });
    }
    if (message.isDeleted) {
      return res.json({ success: true, data: serializeMessage(message) });
    }

    const senderId = String(message.sender?._id || "");
    const isSender = senderId && senderId === String(userId);
    if (!isSender && !canAdminGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Not allowed to delete this message." });
    }

    const now = new Date();
    message.isDeleted = true;
    message.deletedAt = now;
    message.text = DELETED_MESSAGE_TEXT;
    message.mediaUrl = "";
    message.mediaFileName = "";
    message.mediaMime = "";
    message.mediaKind = "";
    message.poll = null;
    message.examChallengeData = null;
    await message.save();

    const pinnedId = group.pinnedMessage?._id
      ? String(group.pinnedMessage._id)
      : String(group.pinnedMessage || "");
    if (pinnedId && pinnedId === String(messageId)) {
      await StudyGroup.updateOne({ _id: groupId }, { $set: { pinnedMessage: null } });
      publishLiveEvent({
        room: `group:${String(groupId)}`,
        event: "group:pinned",
        data: { groupId: String(groupId), message: null },
      }).catch(() => {});
    }

    await StudyGroup.updateOne(
      { _id: groupId },
      {
        $set: {
          lastMessage: buildLastMessageSnapshot(message),
          updatedAt: now,
        },
      },
    );

    const payload = serializeMessage(message);

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:message:deleted",
      data: {
        groupId: String(groupId),
        messageId: String(messageId),
        message: payload,
      },
    }).catch(() => {});

    return res.json({ success: true, data: payload });
  } catch (err) {
    console.error("StudyGroup delete message error:", err);
    return res.status(500).json({ success: false, message: "Could not delete message." });
  }
};

/**
 * @route POST /api/v1/groups/:id/create-exam
 * Owner/admin/subadmin releases a timed live exam from a question bank into group chat.
 */
export const createGroupExamChallenge = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const userId = req.user._id || req.user.id;
    const questionBankId = toObjectId(req.body?.questionBankId);
    const titleInput = String(req.body?.title || "").trim();
    const durationMinutes = Math.min(
      720,
      Math.max(1, parseInt(req.body?.durationMinutes, 10) || 0),
    );
    const questionCount = Math.min(
      200,
      Math.max(1, parseInt(req.body?.questionCount, 10) || 0),
    );
    const rawRelease = req.body?.releaseTime;

    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }
    if (!questionBankId) {
      return res.status(400).json({ success: false, message: "questionBankId is required." });
    }
    if (!durationMinutes) {
      return res.status(400).json({ success: false, message: "durationMinutes must be between 1 and 720." });
    }

    let releaseTime = new Date();
    if (rawRelease) {
      releaseTime = new Date(rawRelease);
      if (Number.isNaN(releaseTime.getTime())) {
        return res.status(400).json({ success: false, message: "Invalid releaseTime." });
      }
    }

    const user = await User.findById(userId).select("name photoUrl userId").lean();
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const group = await StudyGroup.findById(groupId).select(GROUP_SEND_SELECT + " name").lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }
    if (!canModerateGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Only group moderators can create live exams." });
    }

    const bank = await QuestionBank.findById(questionBankId)
      .select("title config totalMarks isPublished isActive createdBy")
      .lean();
    if (!bank) {
      return res.status(404).json({ success: false, message: "Question bank not found." });
    }
    if (!bank.isPublished || bank.isActive === false) {
      return res.status(400).json({ success: false, message: "Question bank must be published and active." });
    }
    if (bank.config?.isOnboardingDiagnostic === true) {
      return res.status(400).json({
        success: false,
        message: "Diagnostic banks cannot be used for group live exams.",
      });
    }

    const totalQuestions = questionCount
      || Number(bank.config?.totalQuestions)
      || 0;
    if (!totalQuestions || totalQuestions < 1) {
      return res.status(400).json({
        success: false,
        message: "Bank has no questions. Pass questionCount or use a bank with questions.",
      });
    }

    const examTitle = (titleInput || bank.title || "Live Exam Challenge").slice(0, 250);
    if (examTitle.length < 3) {
      return res.status(400).json({ success: false, message: "Exam title must be at least 3 characters." });
    }

    const examChallengeData = {
      examId: questionBankId,
      examSourceType: "QuestionBank",
      questionBankId,
      title: examTitle,
      durationMinutes,
      releaseTime,
      totalQuestions,
    };

    const created = await GroupMessage.create({
      groupId,
      sender: buildUserSnapshot(user),
      messageType: "group_exam",
      examChallengeData,
      text: `🏆 ${examTitle}`,
      createdAt: new Date(),
      isPinned: false,
    });

    await StudyGroup.updateOne(
      { _id: groupId },
      {
        $set: {
          lastMessage: buildLastMessageSnapshot(created),
          updatedAt: new Date(),
        },
      },
    );

    const payload = serializeMessage(created);

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:message",
      data: payload,
    }).catch(() => {});

    const recipientIds = (group.memberIds || [])
      .map((id) => String(id))
      .filter((id) => id && id !== String(userId));

    if (recipientIds.length) {
      const examPushMeta = {
        ...examChallengeData,
        examId: String(questionBankId),
      };
      const objectIds = recipientIds
        .filter((id) => mongoose.isValidObjectId(id))
        .map((id) => new mongoose.Types.ObjectId(id));
      User.find({ _id: { $in: objectIds } })
        .select("+fcmToken +fcmTokens notificationPrefs following name")
        .lean()
        .then((members) => Promise.all(
          members.map(async (member) => {
            const payload = groupLiveExamPayload(user, group, examPushMeta, member);
            if (!userAllowsNotificationPush(member.notificationPrefs, payload.type)) return;
            await sendPushToUser(member, payload);
          }),
        ))
        .catch((err) => {
          console.warn("[createGroupExamChallenge] push failed:", err?.message || err);
        });
    }

    return res.status(201).json({ success: true, data: payload });
  } catch (err) {
    console.error("StudyGroup create exam challenge error:", err);
    return res.status(500).json({ success: false, message: "Could not create live exam." });
  }
};

/** @deprecated Use createGroupExamChallenge */
export const createGroupExam = createGroupExamChallenge;

export const setGroupMemberRole = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const memberId = toObjectId(req.params?.memberId);
    const userId = req.user._id || req.user.id;
    const role = String(req.body?.role || "").trim();

    if (!groupId || !memberId) {
      return res.status(400).json({ success: false, message: "Invalid group or member id." });
    }
    if (!["admin", "subadmin", "member"].includes(role)) {
      return res.status(400).json({ success: false, message: "Role must be admin, subadmin, or member." });
    }

    const group = await StudyGroup.findById(groupId).lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const actorRole = getMemberRole(group, userId);
    const targetRole = getMemberRole(group, memberId);

    if (String(memberId) === String(group.createdBy?._id || group.createdBy)) {
      return res.status(403).json({ success: false, message: "Cannot change the group owner's role." });
    }
    if (!canAdminGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Only admins can change member roles." });
    }
    if (actorRole === "admin" && (role === "admin" || targetRole === "admin")) {
      return res.status(403).json({ success: false, message: "Only the owner can manage admins." });
    }

    // MongoDB rejects $pull + $addToSet on the same array path in one update.
    await StudyGroup.findByIdAndUpdate(groupId, {
      $pull: { adminIds: memberId, subAdminIds: memberId },
    });
    const pushUpdate = {};
    if (role === "admin") pushUpdate.adminIds = memberId;
    if (role === "subadmin") pushUpdate.subAdminIds = memberId;
    if (Object.keys(pushUpdate).length) {
      await StudyGroup.findByIdAndUpdate(groupId, { $addToSet: pushUpdate });
    }
    const updated = await StudyGroup.findById(groupId).lean();

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:members",
      data: { groupId: String(groupId) },
    }).catch(() => {});

    const actor = await User.findById(userId).select("name").lean();
    const targetSnap = (updated.memberSnapshots || []).find((m) => String(m._id) === String(memberId));
    const targetName = displayName(targetSnap);
    const roleLabel = role === "admin" ? "an admin" : role === "subadmin" ? "a sub-admin" : "a member";
    await createAndEmitSystemMessage(groupId, {
      event: "member_role_changed",
      text: `${displayName(actor)} made ${targetName} ${roleLabel}`,
      actorId: String(userId),
      actorName: displayName(actor),
      targetId: String(memberId),
      targetName,
    });

    return res.json({
      success: true,
      data: normalizeGroup(updated, userId),
    });
  } catch (err) {
    console.error("StudyGroup set role error:", err);
    return res.status(500).json({ success: false, message: "Could not update member role." });
  }
};

export const removeGroupMember = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const memberId = toObjectId(req.params?.memberId);
    const userId = req.user._id || req.user.id;

    if (!groupId || !memberId) {
      return res.status(400).json({ success: false, message: "Invalid group or member id." });
    }

    const group = await StudyGroup.findById(groupId).lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    if (String(memberId) === String(group.createdBy?._id || group.createdBy)) {
      return res.status(403).json({ success: false, message: "Cannot remove the group owner." });
    }

    const isSelf = String(memberId) === String(userId);
    if (!isSelf && !canAdminGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Only admins can remove members." });
    }

    const removedSnap = (group.memberSnapshots || []).find((m) => String(m._id) === String(memberId));

    const updated = await StudyGroup.findByIdAndUpdate(
      groupId,
      {
        $pull: {
          memberIds: memberId,
          memberSnapshots: { _id: memberId },
          adminIds: memberId,
          subAdminIds: memberId,
        },
      },
      { new: true },
    ).lean();

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:members",
      data: { groupId: String(groupId) },
    }).catch(() => {});

    const targetName = displayName(removedSnap);
    if (isSelf) {
      await createAndEmitSystemMessage(groupId, {
        event: "member_removed",
        text: `${targetName} left the group`,
        targetId: String(memberId),
        targetName,
      });
    } else {
      const actor = await User.findById(userId).select("name").lean();
      await createAndEmitSystemMessage(groupId, {
        event: "member_removed",
        text: `${displayName(actor)} removed ${targetName}`,
        actorId: String(userId),
        actorName: displayName(actor),
        targetId: String(memberId),
        targetName,
      });
    }

    return res.json({
      success: true,
      data: normalizeGroup(updated, userId),
    });
  } catch (err) {
    console.error("StudyGroup remove member error:", err);
    return res.status(500).json({ success: false, message: "Could not remove member." });
  }
};

/**
 * POST /api/v1/groups/:id/upload-photo
 * Admin/owner only — updates StudyGroup.photoUrl only (never User.photoUrl).
 */
export const uploadGroupPhoto = async (req, res) => {
  const tempPath = req.file?.path;
  try {
    const groupId = toObjectId(req.params?.id);
    const userId = req.user._id || req.user.id;

    if (!groupId) {
      cleanTemp(tempPath);
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: "No image received" });
    }

    const group = await StudyGroup.findById(groupId)
      .select("createdBy memberIds adminIds subAdminIds photoUrl")
      .lean();
    if (!group) {
      cleanTemp(tempPath);
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const isMember = (group.memberIds || []).some((id) => String(id) === String(userId));
    if (!isMember) {
      cleanTemp(tempPath);
      return res.status(403).json({ success: false, message: "Join the group first." });
    }
    if (!canAdminGroup(group, userId)) {
      cleanTemp(tempPath);
      return res.status(403).json({ success: false, message: "Only admins can change the group photo." });
    }

    const clientCompressed = isClientPreCompressed(req);
    if (!clientCompressed) {
      const mimeOk = await verifyMagicBytes(req.file.path, req.file.mimetype);
      if (!mimeOk) {
        cleanTemp(tempPath);
        return res.status(400).json({
          success: false,
          message: "Image content does not match its declared type. Upload rejected.",
        });
      }
    }

    let photoUrl;
    const gid = String(groupId);

    if (clientCompressed) {
      const rawBuffer = await fs.promises.readFile(tempPath);
      cleanTemp(tempPath);
      const isPng = String(req.file.mimetype || "").includes("png");
      const innerExt = isPng ? "png" : "jpg";
      const innerMime = isPng ? "image/png" : "image/jpeg";
      const key = `group-avatars/${gid}_${Date.now()}.${innerExt}.gz`;
      photoUrl = await uploadGzippedToR2(key, rawBuffer, innerMime);
    } else {
      let webpBuffer = await sharp(tempPath)
        .resize({ width: 512, height: 512, fit: "cover", position: "attention" })
        .webp({ quality: 80, effort: 4 })
        .toBuffer();
      cleanTemp(tempPath);
      const key = `group-avatars/${gid}_${Date.now()}.webp.gz`;
      photoUrl = await uploadGzippedToR2(key, webpBuffer, "image/webp");
      webpBuffer = null;
    }

    if (isR2Url(group.photoUrl)) {
      deleteFromR2(group.photoUrl).catch((e) =>
        console.warn("⚠️ [GROUP-PHOTO] Old delete failed (non-critical):", e.message)
      );
    }

    const updated = await StudyGroup.findByIdAndUpdate(
      groupId,
      { $set: { photoUrl } },
      { new: true },
    ).lean();

    publishLiveEvent({
      room: `group:${gid}`,
      event: "group:updated",
      data: { groupId: gid, photoUrl },
    }).catch(() => {});

    const actor = await User.findById(userId).select("name").lean();
    await createAndEmitSystemMessage(groupId, {
      event: "group_photo_changed",
      text: `${displayName(actor)} changed the group photo`,
      actorId: String(userId),
      actorName: displayName(actor),
    });

    return res.status(200).json({
      success: true,
      url: photoUrl,
      message: "Group photo updated",
      data: normalizeGroup(updated, userId),
    });
  } catch (err) {
    cleanTemp(tempPath);
    console.error("❌ [GROUP-PHOTO-UPLOAD] Error:", err.message);
    return res.status(500).json({ success: false, message: err.message || "Upload failed" });
  }
};

const ALLOWED_SLOW_MODE_MS = new Set([0, 10_000, 30_000, 60_000, 300_000]);

function slowModeLabel(ms) {
  if (!ms) return "off";
  if (ms === 10_000) return "10 seconds";
  if (ms === 30_000) return "30 seconds";
  if (ms === 60_000) return "1 minute";
  if (ms === 300_000) return "5 minutes";
  return `${Math.round(ms / 1000)} seconds`;
}

export const updateGroupSettings = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const userId = req.user._id || req.user.id;

    if (!groupId) {
      return res.status(400).json({ success: false, message: "Invalid group id." });
    }

    const group = await StudyGroup.findById(groupId)
      .select("createdBy memberIds adminIds subAdminIds settings")
      .lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const isMember = (group.memberIds || []).some((id) => String(id) === String(userId));
    if (!isMember) {
      return res.status(403).json({ success: false, message: "Join the group first." });
    }
    if (!canAdminGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Only admins can change group settings." });
    }

    const settingsUpdate = {};
    const changeParts = [];

    if (req.body?.adminOnly != null) {
      settingsUpdate["settings.adminOnly"] = !!req.body.adminOnly;
      changeParts.push(
        settingsUpdate["settings.adminOnly"]
          ? "turned on admin-only mode"
          : "turned off admin-only mode",
      );
    }

    if (req.body?.slowModeMs != null) {
      const slowModeMs = Math.max(0, parseInt(req.body.slowModeMs, 10) || 0);
      if (!ALLOWED_SLOW_MODE_MS.has(slowModeMs)) {
        return res.status(400).json({
          success: false,
          message: "Invalid slow mode. Allowed: 0, 10000, 30000, 60000, 300000 ms.",
        });
      }
      settingsUpdate["settings.slowModeMs"] = slowModeMs;
      changeParts.push(`set slow mode to ${slowModeLabel(slowModeMs)}`);
    }

    if (!Object.keys(settingsUpdate).length) {
      return res.status(400).json({ success: false, message: "Nothing to update." });
    }

    const updated = await StudyGroup.findByIdAndUpdate(
      groupId,
      { $set: settingsUpdate },
      { new: true },
    ).lean();

    const actor = await User.findById(userId).select("name").lean();
    const actorName = displayName(actor);
    await createAndEmitSystemMessage(groupId, {
      event: "group_settings_changed",
      text: `${actorName} changed group settings (${changeParts.join(", ")})`,
      actorId: String(userId),
      actorName,
    });

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:updated",
      data: { groupId: String(groupId), settings: getGroupSettings(updated) },
    }).catch(() => {});

    return res.json({
      success: true,
      data: normalizeGroup(updated, userId),
    });
  } catch (err) {
    console.error("StudyGroup settings update error:", err);
    return res.status(500).json({ success: false, message: "Could not update group settings." });
  }
};

export const muteGroupMember = async (req, res) => {
  try {
    const groupId = toObjectId(req.params?.id);
    const memberId = toObjectId(req.params?.memberId);
    const userId = req.user._id || req.user.id;

    if (!groupId || !memberId) {
      return res.status(400).json({ success: false, message: "Invalid group or member id." });
    }

    const group = await StudyGroup.findById(groupId)
      .select("createdBy memberIds memberSnapshots adminIds subAdminIds")
      .lean();
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found." });
    }

    const isMember = (group.memberIds || []).some((id) => String(id) === String(userId));
    if (!isMember) {
      return res.status(403).json({ success: false, message: "Join the group first." });
    }
    if (!canAdminGroup(group, userId)) {
      return res.status(403).json({ success: false, message: "Only admins can mute members." });
    }

    if (String(memberId) === String(group.createdBy?._id || group.createdBy)) {
      return res.status(403).json({ success: false, message: "Cannot mute the group owner." });
    }

    const targetSnap = (group.memberSnapshots || []).find((m) => String(m._id) === String(memberId));
    if (!targetSnap) {
      return res.status(404).json({ success: false, message: "Member not found in this group." });
    }

    let mutedUntil = null;
    if (req.body?.muteDuration != null && req.body.muteDuration !== false) {
      const duration = parseInt(req.body.muteDuration, 10);
      if (!Number.isFinite(duration) || duration <= 0) {
        return res.status(400).json({ success: false, message: "muteDuration must be a positive number (ms)." });
      }
      const maxMs = 30 * 24 * 60 * 60 * 1000;
      if (duration > maxMs) {
        return res.status(400).json({ success: false, message: "Mute duration cannot exceed 30 days." });
      }
      mutedUntil = new Date(Date.now() + duration);
    }

    const updated = await StudyGroup.findOneAndUpdate(
      { _id: groupId, "memberSnapshots._id": memberId },
      { $set: { "memberSnapshots.$.mutedUntil": mutedUntil } },
      { new: true },
    ).lean();

    if (!updated) {
      return res.status(404).json({ success: false, message: "Member not found in this group." });
    }

    const actor = await User.findById(userId).select("name").lean();
    const targetName = displayName(targetSnap);
    const actorName = displayName(actor);

    if (mutedUntil) {
      await createAndEmitSystemMessage(groupId, {
        event: "member_muted",
        text: `${actorName} muted ${targetName}`,
        actorId: String(userId),
        actorName,
        targetId: String(memberId),
        targetName,
      });
    } else {
      await createAndEmitSystemMessage(groupId, {
        event: "member_unmuted",
        text: `${actorName} unmuted ${targetName}`,
        actorId: String(userId),
        actorName,
        targetId: String(memberId),
        targetName,
      });
    }

    publishLiveEvent({
      room: `group:${String(groupId)}`,
      event: "group:members",
      data: { groupId: String(groupId) },
    }).catch(() => {});

    return res.json({
      success: true,
      data: normalizeGroup(updated, userId),
    });
  } catch (err) {
    console.error("StudyGroup mute member error:", err);
    return res.status(500).json({ success: false, message: "Could not update mute status." });
  }
};
