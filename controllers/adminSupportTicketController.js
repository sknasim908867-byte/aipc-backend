/**
 * Admin — list / update support tickets (app guide, AI tutor, student hub, Live PA).
 * PATCH: Resolved/Closed sends push; adding/updating adminNote on Open/InProgress sends push.
 */
import SupportTicket from "../models/SupportTicket.js";
import User from "../models/User.js";
import { sendPushNotification } from "../services/pushNotification.js";

const STATUSES = ["Open", "InProgress", "Resolved", "Closed"];

function isTerminal(s) {
    return s === "Resolved" || s === "Closed";
}

/**
 * GET /api/v1/admin/support-tickets
 * Query: status?, page?, limit?
 */
export const listSupportTickets = async (req, res) => {
    try {
        const { status, page = "1", limit = "50" } = req.query || {};
        const q = {};
        if (status && STATUSES.includes(String(status))) {
            q.status = String(status);
        }
        const p = Math.max(1, parseInt(String(page), 10) || 1);
        const lim = Math.min(100, Math.max(1, parseInt(String(limit), 10) || 50));
        const skip = (p - 1) * lim;

        const [tickets, total] = await Promise.all([
            SupportTicket.find(q)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(lim)
                .populate("userId", "name email phone userId")
                .lean(),
            SupportTicket.countDocuments(q),
        ]);

        return res.json({
            success: true,
            tickets,
            total,
            page: p,
            limit: lim,
        });
    } catch (err) {
        console.error("[admin] listSupportTickets:", err?.message || err);
        return res.status(500).json({ success: false, error: err.message || "Failed to list tickets" });
    }
};

/**
 * PATCH /api/v1/admin/support-tickets/:id
 * Body: { status?, adminNote? }
 */
export const patchSupportTicket = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, adminNote } = req.body || {};

        const ticket = await SupportTicket.findById(id);
        if (!ticket) {
            return res.status(404).json({ success: false, error: "Ticket not found" });
        }

        const prevStatus = ticket.status;
        const prevNote = String(ticket.adminNote || "").trim();

        if (status !== undefined) {
            const s = String(status);
            if (!STATUSES.includes(s)) {
                return res.status(400).json({ success: false, error: "Invalid status" });
            }
            ticket.status = s;
        }
        if (adminNote !== undefined) {
            const trimmed = String(adminNote).trim().slice(0, 2000);
            ticket.adminNote = trimmed;
            if (trimmed.length > 0 && trimmed !== prevNote) {
                if (!Array.isArray(ticket.replyThread)) {
                    ticket.replyThread = [];
                }
                ticket.replyThread.push({
                    role: "staff",
                    body: trimmed,
                    createdAt: new Date(),
                });
                ticket.markModified("replyThread");
            }
        }

        await ticket.save();

        const newStatus = ticket.status;
        const newNote = String(ticket.adminNote || "").trim();
        const becameTerminal = isTerminal(newStatus) && !isTerminal(prevStatus);
        const noteAddedOrUpdated =
            adminNote !== undefined && newNote.length > 0 && newNote !== prevNote;

        async function pushTicketToUser(title, body) {
            const user = await User.findById(ticket.userId).select("fcmToken name").lean();
            if (!user?.fcmToken) return;
            await sendPushNotification(user.fcmToken, {
                title,
                body,
                link: "/notifications",
                type: "system",
            }).catch((e) => console.warn("[admin] ticket push failed:", e?.message || e));
        }

        if (becameTerminal) {
            const note = ticket.adminNote?.trim();
            const body =
                newStatus === "Resolved"
                    ? note
                        ? `Your support request is resolved. ${note.slice(0, 160)}${note.length > 160 ? "…" : ""}`
                        : "Your support request has been resolved. Thank you for your patience."
                    : note
                      ? `This ticket was closed. ${note.slice(0, 160)}${note.length > 160 ? "…" : ""}`
                      : "Your support ticket has been closed.";

            await pushTicketToUser(
                newStatus === "Resolved" ? "Support: issue resolved" : "Support: ticket closed",
                body,
            );
        } else if (noteAddedOrUpdated && !isTerminal(newStatus)) {
            await pushTicketToUser(
                "Support update",
                `Our team replied: ${newNote.slice(0, 180)}${newNote.length > 180 ? "…" : ""}`,
            );
        }

        const populated = await SupportTicket.findById(ticket._id)
            .populate("userId", "name email phone userId")
            .lean();

        return res.json({ success: true, ticket: populated });
    } catch (err) {
        console.error("[admin] patchSupportTicket:", err?.message || err);
        return res.status(500).json({ success: false, error: err.message || "Failed to update ticket" });
    }
};
