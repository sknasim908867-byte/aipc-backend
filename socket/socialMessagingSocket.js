/**
 * Socket.io namespace `/social-messages` — presence in Redis + per-user rooms for DM push.
 * Clients must connect with handshake auth: { token: "<JWT>" }.
 */
import jwt from "jsonwebtoken";
import redis from "../config/redis.js";
import User from "../models/userModel.js";

const NS = "/social-messages";
const PRESENCE_PREFIX = "aipc:social:msg:presence:";
const PRESENCE_TTL_SEC = 120;
/** Min interval between Redis SETs for presence (client may ping every few seconds). */
const PRESENCE_REDIS_MIN_INTERVAL_MS = 45_000;

/** @type {import("socket.io").Server | null} */
let _io = null;

export const presenceKey = (userMongoId) => `${PRESENCE_PREFIX}${String(userMongoId)}`;

/**
 * @param {import("socket.io").Server} io
 */
export function initSocialMessagingSocket(io) {
  _io = io;
  const ns = io.of(NS);

  ns.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token || typeof token !== "string") {
      return next(new Error("auth required"));
    }
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const uid = decoded._id || decoded.id || decoded.userId || decoded.sub;
      const idStr = uid != null ? String(uid) : "";
      if (!/^[a-f0-9]{24}$/i.test(idStr)) {
        return next(new Error("invalid user"));
      }
      socket.dmUserId = idStr;
      next();
    } catch {
      next(new Error("invalid token"));
    }
  });

  ns.on("connection", (socket) => {
    const uid = socket.dmUserId;
    socket.join(`user:${uid}`);

    let lastPresenceRedisWriteMs = Number.NEGATIVE_INFINITY;

    const touchPresence = async ({ force } = {}) => {
      try {
        if (redis && redis.status === "ready") {
          const now = Date.now();
          if (!force && now - lastPresenceRedisWriteMs < PRESENCE_REDIS_MIN_INTERVAL_MS) {
            return;
          }
          lastPresenceRedisWriteMs = now;
          await redis.set(presenceKey(uid), "1", "EX", PRESENCE_TTL_SEC);
          User.findByIdAndUpdate(uid, { lastActive: new Date(now) }).catch(() => {});
        }
      } catch {
        /* ignore */
      }
    };

    touchPresence({ force: true });

    socket.on("social:presence", () => {
      touchPresence({ force: false });
    });

    socket.on("disconnect", async () => {
      try {
        if (redis && redis.status === "ready") {
          await redis.del(presenceKey(uid));
        }
      } catch {
        /* ignore */
      }
    });
  });
}

/**
 * @param {string} receiverMongoId
 * @param {string} event
 * @param {object} payload
 */
export function emitDirectMessage(receiverMongoId, event, payload) {
  if (!_io || !receiverMongoId) return;
  _io.of(NS).to(`user:${String(receiverMongoId)}`).emit(event, payload);
}

export function getSocialMessagingNamespace() {
  return NS;
}
