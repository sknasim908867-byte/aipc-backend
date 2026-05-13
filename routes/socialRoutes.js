/**
 * ======================================================================================
 * 🌐 SOCIAL ROUTES (v1.0)
 * ======================================================================================
 * All routes require authentication via protect middleware.
 * ======================================================================================
 */

import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import messageRoutes from "./messageRoutes.js";
import {
    followUser, unfollowUser,
    blockUser, unblockUser, getBlockedUsers,
    getFeed,
    getFriendSuggestions,
    createPost, deletePost,
    toggleLike,
    addComment, getComments,
    reportPost,
    getNotifications, markAllNotificationsRead, markNotificationRead,
    deleteNotification, deleteAllNotifications,
    getPostById,
    saveFcmToken,
    getPublicProfile, getUserPosts,
    getFollowersList, getFollowingList, getLikedPosts,
    repostBankPost, getImportStatus,
    getFriendSearch
} from "../controllers/socialController.js";

const router = express.Router();

// ---- PUBLIC: Notifications count placeholder (no auth required) ----
// Prevents 404 log-flooding from frontend polling before/during login.
router.get("/notifications/count", (req, res) => {
    res.status(200).json({ success: true, count: 0, message: "Notifications placeholder" });
});

// All social routes require auth
router.use(protect);

// ---- MESSAGES (placeholder) ----
router.use("/messages", messageRoutes);

// ---- FEED ----
router.get("/feed", getFeed);
router.get("/suggestions", getFriendSuggestions);

// ---- POSTS ----
router.post("/posts", createPost);
router.get("/posts/:postId", getPostById);
router.delete("/posts/:postId", deletePost);
router.post("/posts/:postId/like", toggleLike);
router.post("/posts/:postId/comments", addComment);
router.get("/posts/:postId/comments", getComments);
router.post("/posts/:postId/report", reportPost);
router.post("/posts/:postId/repost", repostBankPost);
router.get("/posts/:postId/import-status", getImportStatus);

// ---- FOLLOW ----
router.post("/follow/:targetId", followUser);
router.delete("/follow/:targetId", unfollowUser);

// ---- BLOCK ----
router.post("/block/:targetId", blockUser);
router.delete("/block/:targetId", unblockUser);
router.get("/blocked", getBlockedUsers);

// ---- NOTIFICATIONS ----
router.get("/notifications", getNotifications);
router.put("/notifications/read-all", markAllNotificationsRead);
router.delete("/notifications/all", deleteAllNotifications);
router.put("/notifications/:notifId/read", markNotificationRead);
router.delete("/notifications/:notifId", deleteNotification);

// ---- FCM TOKEN ----
router.post("/fcm-token", saveFcmToken);

// ---- PROFILES ----
router.get("/profile/:userId", getPublicProfile);
router.get("/profile/:userId/posts", getUserPosts);
router.get("/profile/:userId/followers", getFollowersList);
router.get("/profile/:userId/following", getFollowingList);
router.get("/profile/:userId/liked", getLikedPosts);

// ---- @MENTION FRIEND SEARCH ----
router.get("/friends", getFriendSearch);

export default router;
