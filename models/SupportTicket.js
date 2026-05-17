import mongoose from "mongoose";

const supportTicketSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        userMessage: { type: String, required: true, trim: true },
        /** Raised from in-app AI Tutor vs Jinn / app guide. */
        source: {
            type: String,
            enum: ["app_guide", "ai_tutor", "live_pa", "student_app"],
            default: "app_guide",
            index: true,
        },
        /** Optional note from admin; first line may be included in the resolution push. Mirrors latest staff thread line. */
        adminNote: { type: String, trim: true, maxlength: 2000 },
        /**
         * Chronological message log: user opener + staff replies so multiple admin messages are retained.
         * Legacy tickets may omit this — fall back to userMessage + adminNote in clients.
         */
        replyThread: {
            type: [
                {
                    role: {
                        type: String,
                        enum: ["user", "staff"],
                        required: true,
                    },
                    body: {
                        type: String,
                        required: true,
                        trim: true,
                        maxlength: 8000,
                    },
                    createdAt: { type: Date, default: Date.now },
                },
            ],
            default: [],
        },
        /** Target calendar resolution time (shown in app + admin). */
        slaResolveBy: { type: Date },
        status: {
            type: String,
            enum: ["Open", "InProgress", "Resolved", "Closed"],
            default: "Open",
            index: true,
        },
    },
    { timestamps: true }
);

/** Documents removed ~90 calendar days after `createdAt` (human ticket archive policy). */
supportTicketSchema.index(
    { createdAt: 1 },
    { expireAfterSeconds: 90 * 24 * 60 * 60 }
);

export default mongoose.models.SupportTicket || mongoose.model("SupportTicket", supportTicketSchema);
