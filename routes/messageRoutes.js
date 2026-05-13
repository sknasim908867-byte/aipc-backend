/**
 * Direct messages — mounted at /social/messages/* (see socialRoutes.js).
 */

import express from "express";
import {
  getConversations,
  getThread,
  markThreadRead,
  sendMessage,
} from "../controllers/messageController.js";

const router = express.Router();

router.get("/conversations", getConversations);
router.get("/:userId", getThread);
router.patch("/:userId/read", markThreadRead);
router.post("/send", sendMessage);
router.post("/:userId", sendMessage);

export default router;
