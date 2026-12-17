/**
 * Direct messages — mounted at /social/messages/* (see socialRoutes.js).
 */

import express from "express";
import {
  getConversations,
  getMutualContacts,
  getThread,
  hideConversation,
  markThreadRead,
  sendMessage,
  deleteMessageForMe,
  deleteMessageForAll,
  editMessage,
  pinMessage,
  unpinMessage,
  restrictMessaging,
  unrestrictMessaging,
} from "../controllers/messageController.js";
import { handleDmUploadRoute } from "../controllers/dmUploadController.js";

const router = express.Router();

router.get("/conversations", getConversations);
router.get("/contacts", getMutualContacts);
router.post("/upload", handleDmUploadRoute);
router.patch("/item/:messageId/delete-for-me", deleteMessageForMe);
router.delete("/item/:messageId/for-all", deleteMessageForAll);
router.patch("/item/:messageId", editMessage);
router.put("/:userId/pin", pinMessage);
router.delete("/:userId/pin", unpinMessage);
router.post("/:userId/restrict", restrictMessaging);
router.delete("/:userId/restrict", unrestrictMessaging);
router.get("/:userId", getThread);
router.delete("/:userId", hideConversation);
router.patch("/:userId/read", markThreadRead);
router.post("/send", sendMessage);
router.post("/:userId", sendMessage);

export default router;
