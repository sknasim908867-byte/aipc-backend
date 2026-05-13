import express from "express";
import { listPublicTutorials } from "../controllers/tutorialController.js";

const router = express.Router();

router.get("/", listPublicTutorials);

export default router;
