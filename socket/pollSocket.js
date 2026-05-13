/**
 * Real-time poll aggregates — clients join room `poll:<postId>` for live percentage updates.
 */
import jwt from "jsonwebtoken";

/** @type {import("socket.io").Namespace | null} */
let pollNamespace = null;

/**
 * @param {string} postId
 * @param {object} payload — { postId, counts, totalVotes, percentages, correctIndex? }
 */
export function emitPollUpdate(postId, payload) {
    if (!pollNamespace || !postId) return;
    pollNamespace.to(`poll:${postId}`).emit("poll:update", payload);
}

/**
 * @param {import("socket.io").Server} io
 */
export function initPollSocket(io) {
    const ns = io.of("/poll");

    ns.use((socket, next) => {
        const token = socket.handshake.auth?.token || socket.handshake.query?.token;
        socket.pollUserId = null;
        if (!token) return next();
        try {
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            socket.pollUserId =
                decoded._id || decoded.id || decoded.userId || decoded.sub || null;
            next();
        } catch {
            next();
        }
    });

    ns.on("connection", (socket) => {
        socket.on("poll:subscribe", ({ postId }) => {
            if (!postId || typeof postId !== "string") return;
            if (!/^[a-f0-9]{24}$/i.test(postId)) return;
            socket.join(`poll:${postId}`);
        });

        socket.on("poll:unsubscribe", ({ postId }) => {
            if (postId) socket.leave(`poll:${postId}`);
        });
    });

    pollNamespace = ns;
}
