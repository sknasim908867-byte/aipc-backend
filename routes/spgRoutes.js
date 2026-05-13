import express from "express";
import multer from "multer";
import QuestionBank from "../models/QuestionBank.js";
import BankImport from "../models/BankImport.js";
import ExamResult from "../models/resultModel.js"; 
import { uploadToR2, deleteFromR2 } from "../config/storage.js";
import { protect, isStaffAdmin } from "../middleware/authMiddleware.js";
import { getPaginatedResults } from "../controllers/resultController.js";

const router = express.Router();

// ─── GET /spg/results?page=1&limit=15 ────────────────────────────────────────
// Paginated exam result history for the authenticated user.
// Response: { data: Result[], hasMore, stats: { avgPercentage, bestScore } }
router.get("/results", protect, getPaginatedResults);

// Multer config (image memory processing) — 5 MB hard cap prevents R2 exhaustion
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

// ======================================================
// 1. GET QUESTION BANKS (tenant-scoped; staff admin may list all)
// ======================================================
router.get("/banks", protect, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    let limit = parseInt(String(req.query.limit), 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 20;
    limit = Math.min(500, limit);
    const skip = (page - 1) * limit;

    const userId = req.user._id;
    let query = {};
    if (!isStaffAdmin(req.user)) {
      const imports = await BankImport.find({ importedBy: userId }).select("bankId").lean();
      const importedIds = imports.map((i) => i.bankId).filter(Boolean);
      query = {
        isActive: true,
        $or: [
          { createdBy: userId },
          { _id: { $in: importedIds } },
          { isGlobal: true },
        ],
      };
    }

    const banks = await QuestionBank.find(query, { 
      title: 1,
      subject: 1, 
      config: 1,
      fileUrl: 1, 
      isPublished: 1,
      isActive: 1,
      expiresAt: 1,
      createdAt: 1 
    })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    
    const formatted = banks.map(b => ({
      _id:      b._id,
      title:    b.title || b.subject,
      subject:  b.subject,
      total:    b?.config?.totalQuestions || 0,
      fileUrl:  b.fileUrl || null,
      expiresAt: b.expiresAt,
      createdAt: b.createdAt
    }));

    res.json(formatted);
  } catch (err) {
    console.error("Get Banks Error:", err);
    res.status(500).json({ error: "Failed to fetch question banks" });
  }
});

// ======================================================
// 2. UPLOAD QUESTION BANK (JSON to R2 + Validity)
// ======================================================
router.post("/banks/upload", protect, async (req, res) => {
  try {
    const { subject, questions, expiresInDays } = req.body;

    if (!subject || !questions || questions.length === 0) {
      return res.status(400).json({ error: "Invalid data provided" });
    }

    // ── DUPLICATE CHECK: Abort if any question text already exists in DB ──
    const incomingTexts = questions
      .map(q => (q.text || q.question || "").trim())
      .filter(Boolean);
    if (incomingTexts.length > 0) {
      const duplicate = await QuestionBank.findOne({
        "questions.text": { $in: incomingTexts }
      }).select("_id").lean();
      if (duplicate) {
        return res.status(400).json({ success: false, message: "repeat question found" });
      }
    }

    console.log(`Uploading Bank: ${subject} (${questions.length} Questions)`);

    const safeSubject = subject.toLowerCase().trim().replace(/[\s\W-]+/g, "_");
    const fileName    = `papers/${safeSubject}_${Date.now()}.json`;
    const fileContent = JSON.stringify(questions);
    const publicUrl   = await uploadToR2(fileName, fileContent);

    let expiryDate = null;
    if (expiresInDays && Number(expiresInDays) > 0) {
      const date = new Date();
      date.setDate(date.getDate() + Number(expiresInDays));
      expiryDate = date;
    }

    let bank = await QuestionBank.findOne({ subject, createdBy: req.user._id });

    if (bank) {
      if (bank.fileUrl && bank.fileUrl !== publicUrl) {
        await deleteFromR2(bank.fileUrl).catch(() => {});
      }
      bank.title       = bank.title || subject;
      bank.fileUrl     = publicUrl;
      bank.isPublished = true;
      bank.isActive    = true;
      bank.config      = { ...(bank.config || {}), totalQuestions: questions.length };
      bank.expiresAt   = expiryDate;
    } else {
      bank = new QuestionBank({
        title:       subject,
        subject,
        createdBy:   req.user._id,
        fileUrl:     publicUrl,
        isPublished: true,
        isActive:    true,
        config:      { totalQuestions: questions.length },
        expiresAt:   expiryDate,
      });
    }

    await bank.save({ validateBeforeSave: false });

    console.log(`Bank Saved: ${publicUrl}`);

    res.json({
      success: true,
      message: "Question Bank Uploaded Successfully!",
      fileUrl: publicUrl,
      total:   questions.length
    });

  } catch (err) {
    console.error("Bank Upload Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// 3. SINGLE IMAGE UPLOAD (For Questions)
// ======================================================
router.post("/upload-image", protect, upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image file provided" });

    const sanitizedName = req.file.originalname
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/_+/g, "_")
      .toLowerCase();
    const fileName = `images/q_img_${Date.now()}_${sanitizedName}`;
    console.log(`Uploading Image: ${fileName}`);
    const publicUrl = await uploadToR2(fileName, req.file.buffer);

    res.json({ success: true, url: publicUrl });

  } catch (err) {
    console.error("Image Upload Error:", err);
    res.status(500).json({ error: "Image upload failed" });
  }
});

// ======================================================
// 4. SUBMIT EXAM RESULT
// ======================================================
router.post("/exams/submit", async (req, res) => {
  try {
    const { 
      studentId, studentName, title, score, total, 
      right, wrong, accuracy, detailedResults 
    } = req.body;

    console.log('[EXAM-TRACE] ENTRY POST /spg/exams/submit (legacy)', {
      payloadKeys: req.body && typeof req.body === 'object' ? Object.keys(req.body) : [],
      origin: req.get('origin') || null,
      studentId: studentId || null,
      title: title || null,
    });
    console.log(`Result Submission: ${studentName || "Guest"} - Score: ${score}`);

    const newResult = new ExamResult({
      studentId:       studentId || null,
      studentName:     studentName || "Anonymous",
      examTitle:       title,
      score,
      totalQuestions:  total,
      correctAnswers:  right,
      wrongAnswers:    wrong,
      accuracy,
      details:         detailedResults,
      submittedAt:     new Date()
    });

    console.log('[EXAM-TRACE] DB_SAVE before ExamResult.save() (spg)');
    try {
      await newResult.save();
      console.log('[EXAM-TRACE] DB_SAVE success (spg)', { _id: String(newResult._id) });
    } catch (saveErr) {
      console.error('[EXAM-TRACE] DB_SAVE FAIL raw Mongoose error (spg):', saveErr);
      throw saveErr;
    }
    console.log('[EXAM-TRACE] REWARD: spg /exams/submit does not credit silverBalance');

    const out = { success: true, message: "Result saved successfully!" };
    console.log('[EXAM-TRACE] EXIT POST /spg/exams/submit', { status: 200, body: out });
    res.json(out);

  } catch (err) {
    console.error("Result Submit Error:", err);
    console.error('[EXAM-TRACE] EXIT POST /spg/exams/submit ERROR', err);
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// 5. DELETE BANK (Database + R2 Cloud)
// ======================================================
router.delete("/banks/:id", protect, async (req, res) => {
  try {
    const bankId = req.params.id;

    const bank = await QuestionBank.findById(bankId);
    
    if (!bank) {
      return res.status(404).json({ error: "Question Bank not found" });
    }

    if (!isStaffAdmin(req.user) && String(bank.createdBy) !== String(req.user._id)) {
      return res.status(403).json({ error: "Not authorized" });
    }

    if (bank.fileUrl) {
      const isDeleted = await deleteFromR2(bank.fileUrl); 
      if (isDeleted) console.log("Cloud file deleted");
    }

    await QuestionBank.findByIdAndDelete(bankId);

    console.log(`Deleted Bank Record: ${bank.title || bank.subject}`);

    res.json({ success: true, message: "Question Bank & Cloud File Deleted" });

  } catch (err) {
    console.error("Delete Error:", err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
