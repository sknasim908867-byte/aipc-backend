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

    // Who triggered this notification (optional for admin/system alerts)
    sender: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
    },

    // Notification type
    type: {
        type: String,
        enum: [
            'follow', 'like', 'comment', 'mention', 'system',
            'bank_import',
            'bank_repost',
            'bank_publish',
            'challenge_created',
            'challenge_joined',
            'challenge_completed',
            'challenge_result',
            'prize_received',
            'room_created',
            'room_update',
            'user_deleted',
            'admin_promo',
            'inactivity',
            'job_alert',
            'daily_reward',
            'silver_daily',
            'gold_loot',
            'exam_alert',
            'exam_countdown',
            'study_journey_engagement',
            'study_journey_sprint',
            'study_journey_morning',
            'study_journey_rescue',
            'battle_alert',
            'pk_battle',
            'classroom_live',
            'welcome_broadcast',
            'support_reply',
            'promo_video',
            'competitor_suggest',
            'message',
            'placement',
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

    // Optional push title (admin/system promos)
    title: {
        type: String,
        default: null,
        maxlength: 128,
    },

    // Rich banner image for admin promos
    imageUrl: {
        type: String,
        default: null,
        maxlength: 512,
    },

    // Extra metadata (actionLabel, badge, timerEndsAt, etc.)
    meta: {
        type: mongoose.Schema.Types.Mixed,
        default: null,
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
