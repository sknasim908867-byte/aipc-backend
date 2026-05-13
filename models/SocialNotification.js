/**
 * ======================================================================================
 * 🔔 SOCIAL NOTIFICATION MODEL (v1.0)
 * ======================================================================================
 * Handles follow, like, comment, mention notifications.
 * Auto-expires after 30 days to keep DB lean on free tier.
 * ======================================================================================
 */

import mongoose from "mongoose";

const socialNotificationSchema = new mongoose.Schema({
    // Who receives this notification
    recipient: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true
    },

    // Who triggered this notification
    sender: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },

    // Notification type
    type: {
        type: String,
        enum: [
            'follow', 'like', 'comment', 'mention', 'system',
            'bank_import',        // Someone imported your shared bank
            'bank_repost',        // Someone reposted your bank share
            'bank_publish',       // A user you follow published a bank
            'challenge_created',  // A user you follow created a challenge
            'challenge_joined',   // Someone joined your challenge
            'challenge_completed',// Someone completed your challenge
            'challenge_result',   // Challenge results are ready
            'prize_received',     // Prize credited to wallet
            'room_created',       // A new live battle room has been created
            'room_update',        // An existing room's state changed
            'user_deleted'        // Admin deleted or banned the user's account
        ],
        required: true,
        index: true
    },

    // Related post (if any)
    post: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Post",
        default: null
    },

    // Related bank (for bank_import / bank_repost / bank_publish)
    bankId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "QuestionBank",
        default: null
    },

    // Denormalized bank title for quick display
    bankTitle: {
        type: String,
        default: null
    },

    // Human-readable message
    message: {
        type: String,
        maxlength: 200,
        default: ""
    },

    // Read status
    isRead: {
        type: Boolean,
        default: false,
        index: true
    },

    // Deep link for notification click
    link: {
        type: String,
        default: null,
        maxlength: 300
    },

    // Related challenge
    challengeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Challenge",
        default: null
    },

    // Related live room (for room_created / room_update)
    roomId: {
        type: String,
        default: null,
        maxlength: 100
    },

    // Host name / room title for room notifications
    roomTitle: {
        type: String,
        default: null,
        maxlength: 100
    }

}, {
    timestamps: true
});

// ======================================================
// 📉 INDEXES
// ======================================================

// Main query: get unread notifications for a user
socialNotificationSchema.index({ recipient: 1, isRead: 1, createdAt: -1 });

// Auto-delete after 30 days (2592000 seconds) — keeps DB lean
socialNotificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2592000 });

// ======================================================
// 🛠️ STATIC METHODS
// ======================================================

socialNotificationSchema.statics.getUnreadCount = async function(userId) {
    return await this.countDocuments({ recipient: userId, isRead: false });
};

socialNotificationSchema.statics.markAllRead = async function(userId) {
    return await this.updateMany(
        { recipient: userId, isRead: false },
        { $set: { isRead: true } }
    );
};

const SocialNotification = mongoose.models.SocialNotification || 
    mongoose.model("SocialNotification", socialNotificationSchema);

export default SocialNotification;
