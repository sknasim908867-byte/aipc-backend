/**
 * Authenticated student — list own tickets & create manual ticket (after AI self-help).
 */
import SupportTicket from "../models/SupportTicket.js";
import User from "../models/User.js";
import { sendWhatsAppAdminAlert } from "../services/whatsappAlert.js";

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
                .select("userMessage status adminNote source createdAt updatedAt")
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

        const doc = await SupportTicket.create({
            userId: uid,
            userMessage: combined.slice(0, 8000),
            status: "Open",
            source: "student_app",
        });

        const u = await User.findById(uid).select("name phone").lean();
        sendWhatsAppAdminAlert(
            { name: u?.name, phone: u?.phone },
            `[STUDENT TICKET]\n${combined.slice(0, 1200)}`,
        ).catch(() => {});

        return res.status(201).json({
            success: true,
            message: "Support ticket created. Our team will review it.",
            ticket: {
                _id: doc._id,
                status: doc.status,
                source: doc.source,
                createdAt: doc.createdAt,
                userMessage: doc.userMessage,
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
