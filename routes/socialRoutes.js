/**
 * ======================================================================================
 * 🌐 SOCIAL ROUTES (v1.0)
 * ======================================================================================
 * All routes require authentication via protect middleware.
 * ======================================================================================
 */

import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import { socialPostRateLimit } from "../middleware/rateLimiter.js";
import messageRoutes from "./messageRoutes.js";
import { searchGifs } from "../controllers/giphyController.js";
import {
    followUser, unfollowUser,
    blockUser, unblockUser, getBlockedUsers,
    getFeed,
    getFriendSuggestions,
    getNearbyUsers,
    createPost, deletePost, updatePost,
    toggleLike,
    addComment, getComments,
    reportPost,
    getNotifications, markAllNotificationsRead, markNotificationRead,
    deleteNotification, deleteAllNotifications, getUnreadCount,
    getPostById,
    saveFcmToken,
    getPublicProfile, getUserPosts,
    getFollowersList, getFollowingList, getLikedPosts,
    repostBankPost, getImportStatus,
    getFriendSearch,
    globalSocialSearch,
    searchUsersQuick,
} from "../controllers/socialController.js";

const router = express.Router();

// All social routes require auth
router.use(protect);

// ---- MESSAGES (placeholder) ----
router.use("/messages", messageRoutes);

// ---- GIPHY (Study Connect GIF search) ----
router.get("/gifs/search", searchGifs);

// ---- FEED ----
router.get("/feed", getFeed);
router.get("/suggestions", getFriendSuggestions);
router.get("/nearby", getNearbyUsers);

// ---- POSTS ----
router.post("/posts", socialPostRateLimit, createPost);
router.get("/posts/:postId", getPostById);
router.delete("/posts/:postId", deletePost);
router.patch("/posts/:postId", updatePost);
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
router.get("/notifications/count", getUnreadCount);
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

// ---- GLOBAL SEARCH (people, posts, hashtags) ----
router.get("/search", globalSocialSearch);
router.get("/search/users", searchUsersQuick);

export default router;
