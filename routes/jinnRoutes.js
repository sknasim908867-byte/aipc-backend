import express from "express";
import { getJinnCatalog, previewJinnFeature } from "../controllers/jinnAgentController.js";
import { protect } from "../middleware/authMiddleware.js";

const router = express.Router();

router.get("/catalog", protect, getJinnCatalog);
router.post("/preview", protect, previewJinnFeature);

export default router;
