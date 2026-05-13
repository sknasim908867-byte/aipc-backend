import mongoose from "mongoose";

const userReportSchema = new mongoose.Schema(
    {
        reporterId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        reportedUserId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        contentId: {
            type: String,
            default: null,
            maxlength: 128,
            index: true,
        },
        contentType: {
            type: String,
            required: true,
            trim: true,
            maxlength: 64,
        },
        reason: {
            type: String,
            trim: true,
            maxlength: 500,
            default: "",
        },
    },
    { timestamps: true }
);

userReportSchema.index({ reporterId: 1, contentType: 1, contentId: 1 });
userReportSchema.index({ createdAt: -1 });

const UserReport =
    mongoose.models.UserReport || mongoose.model("UserReport", userReportSchema);

export default UserReport;
