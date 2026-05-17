/**
 * Authenticated student — list own tickets & create manual ticket (after AI self-help).
 */
import SupportTicket from "../models/SupportTicket.js";
import User from "../models/User.js";
import { sendWhatsAppAdminAlert } from "../services/whatsappAlert.js";
import {
    SUPPORT_CUSTOMER_VISIBLE_EMAIL,
    SUPPORT_TICKET_SLA_DAYS,
    initialSupportTicketPayload,
} from "../utils/supportTicketConstants.js";

/**
 * GET /api/v1/support/my-tickets
 */
export const listMySupportTickets = async (req, res) => {
    try {
        const uid = req.user?._id || req.user?.id;
        if (!uid) {
            return res.status(401).json({ success: false, error: "Unauthorized" });
        }

        const page = Math.max(1, parseInt(String(req.query?.page || "1"), 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(String(req.query?.limit || "30"), 10) || 30));
        const skip = (page - 1) * limit;

        const [tickets, total] = await Promise.all([
            SupportTicket.find({ userId: uid })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .select(
                    "userMessage status adminNote source createdAt updatedAt replyThread slaResolveBy"
                )
                .lean(),
            SupportTicket.countDocuments({ userId: uid }),
        ]);

        return res.json({
            success: true,
            tickets,
            total,
            page,
            limit,
        });
    } catch (err) {
        console.error("[support] listMySupportTickets:", err?.message || err);
        return res.status(500).json({ success: false, error: err.message || "Failed to load tickets" });
    }
};

/**
 * POST /api/v1/support/tickets
 * Body: { message: string }
 */
export const createStudentSupportTicket = async (req, res) => {
    const uid = req.user?._id || req.user?.id;
    if (!uid) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
    }

    const msg = String(req.body?.message || "").trim();
    if (msg.length < 12) {
        return res.status(400).json({
            success: false,
            error: "Please describe your issue in at least 12 characters.",
        });
    }
    if (msg.length > 4000) {
        return res.status(400).json({ success: false, error: "Message is too long." });
    }

    const combined = `[Student app]\n${msg}`;

    try {
        const since = new Date(Date.now() - 15 * 60 * 1000);
        const recent = await SupportTicket.countDocuments({
            userId: uid,
            source: "student_app",
            createdAt: { $gte: since },
        });
        if (recent >= 5) {
            return res.status(429).json({
                success: false,
                error: "Too many tickets in a short time. Please wait and try again.",
            });
        }

        const doc = await SupportTicket.create(
            initialSupportTicketPayload({
                userId: uid,
                userMessage: combined.slice(0, 8000),
                source: "student_app",
            })
        );

        const u = await User.findById(uid).select("name phone").lean();
        sendWhatsAppAdminAlert(
            { name: u?.name, phone: u?.phone },
            `[STUDENT TICKET]\n${combined.slice(0, 1200)}`,
        ).catch(() => {});

        return res.status(201).json({
            success: true,
            message: `Support ticket opened. Our team will review your request. We aim to resolve it within ${SUPPORT_TICKET_SLA_DAYS} days. You will see staff replies below and get a notification when we update your ticket — or email ${SUPPORT_CUSTOMER_VISIBLE_EMAIL}.`,
            supportEmail: SUPPORT_CUSTOMER_VISIBLE_EMAIL,
            slaResolveWithinDays: SUPPORT_TICKET_SLA_DAYS,
            ticket: {
                _id: doc._id,
                status: doc.status,
                source: doc.source,
                createdAt: doc.createdAt,
                slaResolveBy: doc.slaResolveBy,
                userMessage: doc.userMessage,
                replyThread: doc.replyThread,
            },
        });
    } catch (err) {
        console.error("[support] createStudentSupportTicket:", err?.message || err);
        return res.status(500).json({
            success: false,
            error: err.message || "Could not create support ticket.",
        });
    }
};

/**
 * POST /api/v1/support/tickets/:id/reply
 * Authenticated ticket owner adds a follow-up (Open / InProgress only).
 */
export const replyToMySupportTicket = async (req, res) => {
    const uid = req.user?._id || req.user?.id;
    if (!uid) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
    }

    const ticketId = String(req.params?.id || "").trim();
    if (!ticketId || ticketId === "undefined") {
        return res.status(400).json({ success: false, error: "Invalid ticket id." });
    }

    const msg = String(req.body?.message || "").trim();
    if (msg.length < 6) {
        return res.status(400).json({
            success: false,
            error: "Please enter at least 6 characters.",
        });
    }
    if (msg.length > 8000) {
        return res.status(400).json({ success: false, error: "Message is too long." });
    }

    try {
        const ticket = await SupportTicket.findById(ticketId);
        if (!ticket) {
            return res.status(404).json({ success: false, error: "Ticket not found." });
        }
        if (String(ticket.userId) !== String(uid)) {
            return res.status(403).json({ success: false, error: "Not your ticket." });
        }
        if (ticket.status === "Resolved" || ticket.status === "Closed") {
            return res.status(400).json({
                success: false,
                error: "This ticket is closed. Start a new support request if needed.",
            });
        }

        const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000);
        const flood = ticket.replyThread?.filter((m) => m.role === "user" && m.createdAt >= fifteenMinAgo);
        const userLines15m = (flood?.length ?? 0) + 1;
        if (userLines15m > 12) {
            return res.status(429).json({
                success: false,
                error: "Too many replies in a short time. Wait a few minutes and try again.",
            });
        }

        if (!Array.isArray(ticket.replyThread)) ticket.replyThread = [];
        ticket.replyThread.push({
            role: "user",
            body: msg.slice(0, 8000),
            createdAt: new Date(),
        });
        ticket.markModified("replyThread");

        /** Surface latest user line so legacy admins that sort by `adminNote` stay informed. */
        ticket.userMessage =
            `[Follow-up ×${ticket.replyThread.filter((x) => x.role === "user").length}] ${msg.slice(0, 2000)}`.slice(
                0,
                8000,
            );

        await ticket.save();

        const u = await User.findById(uid).select("name phone").lean();
        sendWhatsAppAdminAlert(
            { name: u?.name, phone: u?.phone },
            `[STUDENT REPLY TICKET ${ticket._id.toString()}]\n${msg.slice(0, 1200)}`,
        ).catch(() => {});

        return res.status(200).json({
            success: true,
            ticket: {
                _id: ticket._id,
                status: ticket.status,
                replyThread: ticket.replyThread,
                updatedAt: ticket.updatedAt,
            },
        });
    } catch (err) {
        console.error("[support] replyToMySupportTicket:", err?.message || err);
        return res.status(500).json({ success: false, error: err.message || "Could not save reply." });
    }
};
