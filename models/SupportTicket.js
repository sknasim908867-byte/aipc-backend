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
        /** Optional note from admin; first line may be included in the resolution push. */
        adminNote: { type: String, trim: true, maxlength: 2000 },
        status: {
            type: String,
            enum: ["Open", "InProgress", "Resolved", "Closed"],
            default: "Open",
            index: true,
        },
    },
    { timestamps: true }
);

export default mongoose.models.SupportTicket || mongoose.model("SupportTicket", supportTicketSchema);
