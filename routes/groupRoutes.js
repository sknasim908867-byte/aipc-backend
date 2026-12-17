import express from "express";
import multer from "multer";
import path from "path";
import { fileURLToPath } from "url";
import { protect } from "../middleware/authMiddleware.js";
import {
  addGroupMembers,
  createGroup,
  createGroupExamChallenge,
  deleteGroupMessage,
  getGroupById,
  getGroupMessages,
  joinGroup,
  leaveGroup,
  listGroups,
  markGroupMessageDelivered,
  markGroupMessageRead,
  pinGroupMessage,
  postGroupMessage,
  removeGroupMember,
  setGroupMemberRole,
  unpinGroupMessage,
  updateGroupName,
  updateGroupSettings,
  uploadGroupPhoto,
  muteGroupMember,
  voteGroupPoll,
} from "../controllers/groupController.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMP_DIR = path.join(__dirname, "../temp/");

const ALLOWED_IMAGE_MIMES = ["image/jpeg", "image/jpg", "image/png", "image/webp"];

const groupPhotoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, TEMP_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".bin";
      const gid = String(req.params?.id || "group");
      cb(null, `group_photo_${gid}_${req.user?.id || "anon"}_${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_MIMES.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only JPG, PNG, or WEBP images are allowed"), false);
  },
});

const router = express.Router();

router.use(protect);

router.get("/", listGroups);
router.post("/", createGroup);
router.get("/:id", getGroupById);
router.patch("/:id", updateGroupName);
router.patch("/:id/settings", updateGroupSettings);
router.post("/:id/upload-photo", groupPhotoUpload.single("photo"), uploadGroupPhoto);
router.post("/:id/members", addGroupMembers);
router.post("/:id/join", joinGroup);
router.post("/:id/leave", leaveGroup);
router.put("/:id/pin", pinGroupMessage);
router.delete("/:id/pin", unpinGroupMessage);
router.get("/:id/messages", getGroupMessages);
router.post("/:id/messages", postGroupMessage);
router.delete("/:id/messages/:messageId", deleteGroupMessage);
router.post("/:id/create-exam", createGroupExamChallenge);
router.post("/:id/messages/:messageId/vote", voteGroupPoll);
router.post("/:id/members/:memberId/role", setGroupMemberRole);
router.patch("/:id/members/:memberId/mute", muteGroupMember);
router.delete("/:id/members/:memberId", removeGroupMember);
router.post("/:id/messages/:messageId/delivered", markGroupMessageDelivered);
router.post("/:id/messages/:messageId/read", markGroupMessageRead);

export default router;
