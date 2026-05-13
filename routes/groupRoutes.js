import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
  createGroup,
  getGroupMessages,
  joinGroup,
  leaveGroup,
  listGroups,
  markGroupMessageDelivered,
  markGroupMessageRead,
  postGroupMessage,
} from "../controllers/groupController.js";

const router = express.Router();

router.use(protect);

router.get("/", listGroups);
router.post("/", createGroup);
router.post("/:id/join", joinGroup);
router.post("/:id/leave", leaveGroup);
router.get("/:id/messages", getGroupMessages);
router.post("/:id/messages", postGroupMessage);
router.post("/:id/messages/:messageId/delivered", markGroupMessageDelivered);
router.post("/:id/messages/:messageId/read", markGroupMessageRead);

export default router;
