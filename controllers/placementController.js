/**
 * controllers/placementController.js
 * ──────────────────────────────────────────────────────────────────────────
 * AI Placement Office — complete backend logic.
 *
 * Student routes (JWT required):
 *   GET  /placement/profile           → own placement profile + readiness
 *   POST /placement/profile           → upsert basic placement info
 *   GET  /placement/jobs              → daily curated job feed (5-10 items, status=active only)
 *   POST /placement/apply/:jobId      → track application
 *   POST /placement/jobs/:id/report   → report spam/fake job (80% auto-takedown)
 *   POST /placement/hr/jobs           → HR job submission (isGovt ALWAYS stripped)
 *   POST /placement/docs              → update document locker
 *   GET  /placement/missions          → mission checklist + streak
 *   POST /placement/missions/complete → mark a mission done
 *   GET  /placement/proof             → show success proof/trust layer
 *   POST /placement/ai-content        → generate resume summary, email, pitch
 *
 * Admin routes (JWT + admin role required):
 *   GET  /placement/admin/students    → CRM pipeline view with filters/pagination
 *   PATCH /placement/admin/students/:id/stage → move CRM stage
 *   GET  /placement/admin/tasks       → all counselor task queue
 *   POST /placement/admin/tasks       → create a task
 *   PATCH /placement/admin/tasks/:id  → update task status/note
 *   GET  /placement/admin/funnel      → funnel analytics by stage/region
 *   POST /placement/admin/jobs        → create a new job listing
 *   PATCH /placement/admin/jobs/:id   → update / toggle job
 *   DELETE /placement/admin/jobs/:id  → delete job
 *   POST /placement/admin/dropout-scan → trigger dropout recovery scan
 */

import mongoose from "mongoose";
import PlacementProfile     from "../models/PlacementProfile.js";
import PlacementTask        from "../models/PlacementTask.js";
import PlacementJob         from "../models/PlacementJob.js";
import PlacementApplication from "../models/PlacementApplication.js";
import User                 from "../models/userModel.js";
import { sendAIPCNotification } from "../services/retentionEngine.js";

const toObjectId = (v) => {
  try { return new mongoose.Types.ObjectId(String(v)); } catch { return null; }
};

/** Strict 24-hex ObjectId — avoids CastErrors from garbage tokens (e.g. "null", "undefined"). */
function assertValidUserObjectId(id) {
  if (id == null) return null;
  const s = String(id).trim();
  if (!s || s === "null" || s === "undefined") return null;
  if (s.length !== 24 || !/^[a-fA-F0-9]{24}$/.test(s)) return null;
  return mongoose.Types.ObjectId.isValid(s) ? s : null;
}

// ── Readiness computation ──────────────────────────────────────────────────
// Max 100pts: profile(20) + test(25) + resume(20) + missions(20) +
//             response(10) + consistency(5)
async function computeReadiness(userId, profile, user) {
  let profileScore = 0;
  const u = user || await User.findById(userId)
    .select("name email phone photoUrl bio profile targetExams stream")
    .lean();

  if (u?.name)         profileScore += 4;
  if (u?.phone)        profileScore += 4;
  if (u?.photoUrl)     profileScore += 3;
  if (u?.bio)          profileScore += 3;
  if (u?.profile?.state)  profileScore += 2;
  if (u?.targetExams?.length) profileScore += 4;
  profileScore = Math.min(profileScore, 20);

  const resumeScore = profile?.docs?.resumeUrl ? 20 : 0;

  const m = profile?.missions || {};
  let missionScore = 0;
  if (m.profileCompleted)   missionScore += 4;
  if (m.resumeUploaded)     missionScore += 4;
  if (m.mockInterviewDone)  missionScore += 4;
  if (m.applied3Jobs)       missionScore += 4;
  if (m.respondedIn24h)     missionScore += 4;
  missionScore = Math.min(missionScore, 20);

  // Response score based on last active date
  const daysSinceActive = profile?.lastActiveAt
    ? Math.floor((Date.now() - new Date(profile.lastActiveAt).getTime()) / 86_400_000)
    : 999;
  const responseScore = daysSinceActive <= 1 ? 10 : daysSinceActive <= 3 ? 7 : daysSinceActive <= 7 ? 3 : 0;

  // Consistency score based on mission streak
  const streakDays = profile?.missions?.streakDays ?? 0;
  const consistencyScore = streakDays >= 7 ? 5 : streakDays >= 3 ? 3 : streakDays >= 1 ? 1 : 0;

  const testScore = 0; // Extend: query latest exam result score

  const total = profileScore + testScore + resumeScore + missionScore + responseScore + consistencyScore;

  return {
    profileScore, testScore, resumeScore, missionScore,
    responseScore, consistencyScore, total,
    computedAt: new Date(),
  };
}

// ── Dropout risk score ──────────────────────────────────────────────────────
function computeDropoutRisk(profile) {
  const daysSilent = profile?.lastActiveAt
    ? Math.floor((Date.now() - new Date(profile.lastActiveAt).getTime()) / 86_400_000)
    : 999;
  const stageInactive = profile?.crmStage === "inactive";
  const neverApplied  = !profile?.appliedJobs?.length;
  const noResume      = !profile?.docs?.resumeUrl;

  let risk = 0;
  if (daysSilent >= 30) risk += 40;
  else if (daysSilent >= 14) risk += 25;
  else if (daysSilent >= 7)  risk += 15;
  if (stageInactive) risk += 20;
  if (neverApplied)  risk += 20;
  if (noResume)      risk += 20;
  return Math.min(risk, 100);
}

// ═══════════════════════════════════════════════════════════════════════════
// STUDENT HANDLERS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * GET /placement/profile
 * Own placement profile + computed readiness. Creates one if it doesn't exist.
 */
export const getMyPlacementProfile = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;

    let profile = await PlacementProfile.findOne({ userId }).lean();
    if (!profile) {
      // Auto-create on first visit
      const created = await PlacementProfile.create({ userId });
      profile = created.toObject();
    }

    const readiness = await computeReadiness(userId, profile);

    return res.json({ success: true, profile: { ...profile, readiness } });
  } catch (err) {
    console.error("[Placement/getMyProfile]", err.message);
    return res.status(500).json({ success: false, message: "Failed to load profile." });
  }
};

/**
 * POST /placement/profile
 * Upsert basic placement info (target role, preferred location, availability).
 */
export const upsertMyPlacementProfile = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const allowed = ["targetRole", "preferredLocation", "availability", "experienceYears", "expectedSalary"];
    const $set = {};

    for (const f of allowed) {
      if (req.body[f] !== undefined) $set[f] = req.body[f];
    }
    $set.lastActiveAt = new Date();

    const profile = await PlacementProfile.findOneAndUpdate(
      { userId },
      { $set },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    return res.json({ success: true, profile });
  } catch (err) {
    console.error("[Placement/upsertProfile]", err.message);
    return res.status(500).json({ success: false, message: "Update failed." });
  }
};

/**
 * GET /placement/jobs
 * Daily curated job feed. Returns max 10 active jobs not yet applied to.
 * Lightweight: only title, company, role, location, salary, applyUrl.
 */
export const getDailyJobFeed = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const profile = await PlacementProfile.findOne({ userId }).select("appliedJobs").lean();
    const appliedIds = (profile?.appliedJobs || []).map((j) => String(j.jobId)).filter(Boolean);

    const now = new Date();
    const jobs = await PlacementJob.find({
      isActive: true,
      status:   'active',
      $or: [{ expiresAt: { $gt: now } }, { expiresAt: null }],
      _id: { $nin: appliedIds.map(toObjectId).filter(Boolean) },
    })
      .sort({ isFeatured: -1, isGovt: -1, postedAt: -1 })
      .limit(10)
      .select("title company role location salary applyUrl applyEmail officialApplyLink postedAt isFeatured isGovt examCategories")
      .lean();

    // Increment view count on returned jobs (fire-and-forget; fuels the anti-spam ratio)
    const jobIds = jobs.map((j) => j._id);
    if (jobIds.length > 0) {
      PlacementJob.updateMany(
        { _id: { $in: jobIds } },
        { $inc: { views: 1 } }
      ).exec().catch(() => {});
    }

    return res.json({ success: true, jobs });
  } catch (err) {
    console.error("[Placement/getDailyJobFeed]", err.message);
    return res.status(500).json({ success: false, message: "Could not load jobs." });
  }
};

/**
 * POST /placement/apply/:jobId
 * Track that a student applied to a job. Caps at 100 entries.
 */
export const applyToJob = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const jobId  = toObjectId(req.params.jobId);
    if (!jobId) return res.status(400).json({ success: false, message: "Invalid jobId." });

    const job = await PlacementJob.findById(jobId).select("companyName company role location title").lean();

    const appliedEntry = {
      jobId,
      companyName: job?.company || job?.companyName || "Unknown",
      role:        job?.role || job?.title || "Unknown",
      location:    job?.location || "",
      appliedAt:   new Date(),
      status:      "applied",
    };

    const profile = await PlacementProfile.findOneAndUpdate(
      { userId },
      {
        $push: {
          appliedJobs: {
            $each:     [appliedEntry],
            $slice:    -100,
            $position: 0,
          },
        },
        $set: {
          lastActiveAt: new Date(),
          "missions.applied3Jobs": true,
        },
      },
      { upsert: true, new: true }
    );

    // Increment apply count on job (fire-and-forget)
    PlacementJob.findByIdAndUpdate(jobId, { $inc: { applyCount: 1 } }).exec().catch(() => {});

    // Write an ATS PlacementApplication document (upsert — idempotent on re-apply).
    // Capture the student's current readiness score as the examScore signal.
    const profileForScore = await PlacementProfile.findOne({ userId }).select("readiness").lean();
    const examScore = profileForScore?.readiness?.total ?? 0;
    PlacementApplication.findOneAndUpdate(
      { jobId, studentId: userId },
      {
        $setOnInsert: {
          jobId,
          studentId:   userId,
          hrId:        job?.createdBy || null,
          examScore,
          status:      "applied",
          statusUpdatedAt: new Date(),
          nudgeSent:   false,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).exec().catch((e) => console.error("[Placement/applyToJob] ATS upsert error:", e.message));

    return res.json({ success: true, message: "Application tracked.", appliedJobs: profile.appliedJobs });
  } catch (err) {
    console.error("[Placement/applyToJob]", err.message);
    return res.status(500).json({ success: false, message: "Apply failed." });
  }
};

/**
 * POST /placement/docs
 * Update student document locker. Whitelist-only fields.
 */
export const updateDocs = async (req, res) => {
  try {
    const userId  = req.user?._id || req.user?.id;
    const allowed = ["coverLetterText", "portfolioUrl", "introVideoUrl", "whatsappPitch", "hrEmailTemplate"];
    const $set = { lastActiveAt: new Date() };

    for (const f of allowed) {
      if (req.body[f] !== undefined) {
        $set[`docs.${f}`] = typeof req.body[f] === "string"
          ? req.body[f].trim().slice(0, f === "coverLetterText" ? 3000 : 2000)
          : req.body[f];
      }
    }

    if (req.body.certificate && typeof req.body.certificate === "string") {
      await PlacementProfile.findOneAndUpdate(
        { userId },
        {
          $push: { "docs.certificates": { $each: [req.body.certificate.trim().slice(0, 600)], $slice: -10 } },
          $set: { lastActiveAt: new Date() },
        },
        { upsert: true }
      );
      return res.json({ success: true, message: "Certificate added." });
    }

    await PlacementProfile.findOneAndUpdate(
      { userId },
      { $set },
      { upsert: true }
    );

    return res.json({ success: true, message: "Documents updated." });
  } catch (err) {
    console.error("[Placement/updateDocs]", err.message);
    return res.status(500).json({ success: false, message: "Update failed." });
  }
};

/**
 * GET /placement/missions
 * Current mission checklist + streak + readiness score.
 */
export const getMissions = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const profile = await PlacementProfile.findOne({ userId }).lean();
    const readiness = await computeReadiness(userId, profile);

    return res.json({
      success: true,
      missions: profile?.missions || {},
      streak:   profile?.missions?.streakDays ?? 0,
      readiness,
    });
  } catch (err) {
    console.error("[Placement/getMissions]", err.message);
    return res.status(500).json({ success: false, message: "Could not load missions." });
  }
};

/**
 * POST /placement/missions/complete
 * Mark a mission as done. Body: { mission: "resumeUploaded" }
 */
export const completeMission = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const VALID_MISSIONS = [
      "profileCompleted", "resumeUploaded", "mockInterviewDone",
      "applied3Jobs", "respondedIn24h", "joinedPlacementGrp",
    ];
    const mission = req.body?.mission;
    if (!VALID_MISSIONS.includes(mission)) {
      return res.status(400).json({ success: false, message: "Invalid mission." });
    }

    const $set = {
      [`missions.${mission}`]: true,
      lastActiveAt: new Date(),
    };

    // Increment streak
    const profile = await PlacementProfile.findOne({ userId }).select("missions").lean();
    const allDone = VALID_MISSIONS.filter((m) => m !== mission).every((m) => profile?.missions?.[m]);
    if (allDone) {
      $set["missions.completedAt"] = new Date();
      $set["missions.streakDays"]  = (profile?.missions?.streakDays ?? 0) + 1;
    }

    const updated = await PlacementProfile.findOneAndUpdate(
      { userId },
      { $set },
      { upsert: true, new: true }
    );

    const readiness = await computeReadiness(userId, updated.toObject ? updated.toObject() : updated);

    return res.json({ success: true, missions: updated.missions, readiness });
  } catch (err) {
    console.error("[Placement/completeMission]", err.message);
    return res.status(500).json({ success: false, message: "Mission update failed." });
  }
};

/**
 * GET /placement/proof
 * Public proof/trust layer: verified selections across platform.
 */
export const getProofFeed = async (req, res) => {
  try {
    const proofs = await PlacementProfile.find({
      "successStory.isVerified": true,
    })
      .select("successStory userId")
      .sort({ "successStory.verifiedAt": -1 })
      .limit(20)
      .lean();

    const userIds = proofs.map((p) => p.userId);
    const users = await User.find({ _id: { $in: userIds } })
      .select("name photoUrl state")
      .lean();
    const userMap = Object.fromEntries(users.map((u) => [String(u._id), u]));

    const feed = proofs.map((p) => ({
      story: p.successStory,
      student: {
        name: userMap[String(p.userId)]?.name || "Student",
        photoUrl: userMap[String(p.userId)]?.photoUrl || null,
        state:    userMap[String(p.userId)]?.state || "",
      },
    }));

    return res.json({ success: true, proof: feed });
  } catch (err) {
    console.error("[Placement/getProofFeed]", err.message);
    return res.status(500).json({ success: false, message: "Could not load proof." });
  }
};

/**
 * POST /placement/ai-content
 * Generate AI resume summary, cold email, WhatsApp pitch.
 * Lightweight: uses a simple template engine (no external AI call) to avoid cost.
 * For premium users, this can be wired to the existing AI tutor engine.
 */
export const generateAiContent = async (req, res) => {
  try {
    const rawUserId = req.user?._id || req.user?.id;
    const userId = assertValidUserObjectId(rawUserId);
    if (!userId) {
      return res.status(400).json({ success: false, message: "Invalid user id." });
    }

    const user = await User.findById(userId)
      .select("name profile targetExams stream bio")
      .lean();

    const profile = await PlacementProfile.findOne({ userId }).select("docs").lean();

    const name         = user?.name || "Student";
    const state        = user?.profile?.state || "India";
    const qualification = user?.profile?.qualification || "Graduate";
    const targetExam   = user?.targetExams?.[0] || "Government Exam";
    const bio          = user?.bio || "";

    const summary = `${name} is a ${qualification} from ${state} preparing for ${targetExam}. ${bio ? bio + " " : ""}Seeking roles aligned with their exam preparation and skills.`.trim();

    const coldEmail = `Subject: Application for [Role] – ${name}\n\nDear Hiring Manager,\n\nI am ${name}, a ${qualification} from ${state} actively seeking opportunities in [field]. I am well-prepared in ${targetExam} topics and bring strong analytical and problem-solving skills.\n\nPlease find my resume attached. I look forward to discussing how I can contribute to your team.\n\nBest regards,\n${name}`;

    const whatsappPitch = `Hi, I am ${name} — ${qualification} from ${state}. Actively looking for job opportunities. My skills include [add your key skills]. Please let me know if there are any openings suitable for me. Thank you!`;

    const hrIntro = `Hello Sir/Ma'am, I am ${name}, a ${qualification} from ${state}. I came across your company and am keenly interested in joining. I have been preparing for ${targetExam} and believe my skills match your requirements. Would love to connect!`;

    const $set = {
      aiSummary: summary.slice(0, 2000),
      aiLastGeneratedAt: new Date(),
      "docs.whatsappPitch": whatsappPitch.slice(0, 1000),
      "docs.hrEmailTemplate": coldEmail.slice(0, 2000),
      lastActiveAt: new Date(),
    };

    await PlacementProfile.findOneAndUpdate(
      { userId },
      { $set },
      { upsert: true }
    );

    return res.json({
      success: true,
      content: { summary, coldEmail, whatsappPitch, hrIntro },
    });
  } catch (err) {
    console.error("[Placement/generateAiContent]", err.message);
    return res.status(500).json({ success: false, message: "Content generation failed." });
  }
};

/**
 * POST /placement/unlock-profile-views
 * Unlocks "Who Viewed My Profile" for 7 days.
 *   • Plus-tier (premiumPlacement) users: free unlock, no coin deduction.
 *   • Free-tier users: deducts 1 Gold Coin atomically and sets viewsUnlockedUntil.
 * Runs entirely on local mock data on the frontend — this endpoint only manages
 * the unlock gate, so it never hits an expensive view-tracking query.
 */
export const unlockProfileViews = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;

    const profile = await PlacementProfile.findOne({ userId })
      .select("premiumPlacement viewsUnlockedUntil")
      .lean();

    // Plus-tier: free unlock — no coin needed
    if (profile?.premiumPlacement) {
      const viewsUnlockedUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await PlacementProfile.findOneAndUpdate(
        { userId },
        { $set: { viewsUnlockedUntil, lastActiveAt: new Date() } },
        { upsert: true }
      );
      return res.json({ success: true, isPremiumUnlock: true, viewsUnlockedUntil });
    }

    // Already unlocked and still active
    if (profile?.viewsUnlockedUntil && new Date(profile.viewsUnlockedUntil) > new Date()) {
      return res.json({ success: true, alreadyActive: true, viewsUnlockedUntil: profile.viewsUnlockedUntil });
    }

    // Deduct 1 Gold Coin atomically — only if balance >= 1
    const updatedUser = await User.findOneAndUpdate(
      { _id: userId, goldBalance: { $gte: 1 } },
      { $inc: { goldBalance: -1 } },
      { new: true, select: "goldBalance" }
    );

    if (!updatedUser) {
      return res.status(402).json({
        success: false,
        message: "Insufficient Gold Coins. Earn or purchase Gold Coins to unlock.",
      });
    }

    const viewsUnlockedUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await PlacementProfile.findOneAndUpdate(
      { userId },
      { $set: { viewsUnlockedUntil, lastActiveAt: new Date() } },
      { upsert: true }
    );

    return res.json({
      success: true,
      message: "HR views unlocked for 7 days!",
      viewsUnlockedUntil,
      goldBalance: updatedUser.goldBalance,
    });
  } catch (err) {
    console.error("[Placement/unlockProfileViews]", err.message);
    return res.status(500).json({ success: false, message: "Unlock failed. Please try again." });
  }
};

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN HANDLERS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * GET /placement/admin/students
 * CRM pipeline with filters: stage, counselor, premiumOnly, dropout, search.
 * Paginated, lean, only returns fields needed for the table.
 */
export const adminListStudents = async (req, res) => {
  try {
    const {
      stage, counselor, premium, dropout, search,
      page = 1, limit = 30,
    } = req.query;

    const filter = {};
    if (stage)    filter.crmStage = stage;
    if (counselor) filter.assignedCounselor = toObjectId(counselor);
    if (premium === "true") filter.premiumPlacement = true;
    if (dropout === "true") filter.dropoutRiskScore = { $gte: 50 };

    const skip = (Math.max(1, Number(page)) - 1) * Math.min(Number(limit), 100);

    let profileQuery = PlacementProfile.find(filter)
      .sort({ dropoutRiskScore: -1, updatedAt: -1 })
      .skip(skip)
      .limit(Math.min(Number(limit), 100))
      .select("userId crmStage readiness missions premiumPlacement dropoutRiskScore lastActiveAt assignedCounselor")
      .lean();

    const [profiles, total] = await Promise.all([
      profileQuery,
      PlacementProfile.countDocuments(filter),
    ]);

    // Hydrate user info
    const userIds = profiles.map((p) => p.userId);
    let users = await User.find({ _id: { $in: userIds } })
      .select("name email phone photoUrl state targetExams isPremium")
      .lean();

    if (search) {
      const q = search.toLowerCase();
      users = users.filter(
        (u) => u.name?.toLowerCase().includes(q) || u.email?.toLowerCase().includes(q)
      );
    }

    const userMap = Object.fromEntries(users.map((u) => [String(u._id), u]));
    const rows = profiles.map((p) => ({
      ...p,
      user: userMap[String(p.userId)] || null,
    }));

    return res.json({ success: true, rows, total, page: Number(page) });
  } catch (err) {
    console.error("[Placement/adminListStudents]", err.message);
    return res.status(500).json({ success: false, message: "Failed to load students." });
  }
};

/**
 * PATCH /placement/admin/students/:id/stage
 * Move student CRM stage. Logs history entry.
 */
export const adminUpdateStage = async (req, res) => {
  try {
    const adminId = req.user?._id || req.user?.id;
    const { stage, note } = req.body;
    const VALID_STAGES = [
      "new_lead", "profile_pending", "outreach_ready", "applied",
      "shortlisted", "interview", "selected", "inactive",
    ];
    if (!VALID_STAGES.includes(stage)) {
      return res.status(400).json({ success: false, message: "Invalid stage." });
    }

    const profile = await PlacementProfile.findByIdAndUpdate(
      req.params.id,
      {
        $set: { crmStage: stage, ...(note ? { counselorNote: note.slice(0, 2000) } : {}) },
        $push: {
          stageHistory: {
            $each:  [{ stage, changedAt: new Date(), changedBy: adminId }],
            $slice: -50,
          },
        },
      },
      { new: true }
    );

    if (!profile) return res.status(404).json({ success: false, message: "Profile not found." });

    return res.json({ success: true, crmStage: profile.crmStage, stageHistory: profile.stageHistory });
  } catch (err) {
    console.error("[Placement/adminUpdateStage]", err.message);
    return res.status(500).json({ success: false, message: "Stage update failed." });
  }
};

/**
 * GET /placement/admin/tasks
 * All counselor tasks with filters.
 */
export const adminListTasks = async (req, res) => {
  try {
    const { status, taskType, assignedTo, priority, page = 1 } = req.query;
    const filter = {};
    if (status)     filter.status   = status;
    if (taskType)   filter.taskType = taskType;
    if (assignedTo) filter.assignedTo = toObjectId(assignedTo);
    if (priority)   filter.priority = priority;

    const skip = (Math.max(1, Number(page)) - 1) * 50;
    const [tasks, total] = await Promise.all([
      PlacementTask.find(filter)
        .sort({ priority: -1, dueAt: 1, createdAt: -1 })
        .skip(skip)
        .limit(50)
        .lean(),
      PlacementTask.countDocuments(filter),
    ]);

    // Hydrate student names
    const studentIds = [...new Set(tasks.map((t) => String(t.studentId)))];
    const students = await User.find({ _id: { $in: studentIds } })
      .select("name email phone photoUrl")
      .lean();
    const sMap = Object.fromEntries(students.map((u) => [String(u._id), u]));

    const rows = tasks.map((t) => ({ ...t, student: sMap[String(t.studentId)] || null }));

    return res.json({ success: true, rows, total, page: Number(page) });
  } catch (err) {
    console.error("[Placement/adminListTasks]", err.message);
    return res.status(500).json({ success: false, message: "Failed to load tasks." });
  }
};

/**
 * POST /placement/admin/tasks
 * Create a counselor task.
 */
export const adminCreateTask = async (req, res) => {
  try {
    const adminId = req.user?._id || req.user?.id;
    const { studentId, taskType, title, note, priority, dueAt, assignedTo } = req.body;

    if (!studentId || !title) {
      return res.status(400).json({ success: false, message: "studentId and title are required." });
    }

    const task = await PlacementTask.create({
      studentId:  toObjectId(studentId),
      createdBy:  adminId,
      assignedTo: assignedTo ? toObjectId(assignedTo) : adminId,
      taskType:   taskType || "general",
      title:      String(title).trim().slice(0, 200),
      note:       note ? String(note).trim().slice(0, 1000) : undefined,
      priority:   priority || "medium",
      dueAt:      dueAt ? new Date(dueAt) : undefined,
    });

    return res.status(201).json({ success: true, task });
  } catch (err) {
    console.error("[Placement/adminCreateTask]", err.message);
    return res.status(500).json({ success: false, message: "Task creation failed." });
  }
};

/**
 * PATCH /placement/admin/tasks/:id
 * Update task status, outcomeNote, assignedTo.
 */
export const adminUpdateTask = async (req, res) => {
  try {
    const allowed = ["status", "outcomeNote", "assignedTo", "priority", "dueAt", "note"];
    const $set = {};
    for (const f of allowed) {
      if (req.body[f] !== undefined) $set[f] = req.body[f];
    }
    if ($set.status === "completed") $set.completedAt = new Date();

    const task = await PlacementTask.findByIdAndUpdate(
      req.params.id,
      { $set },
      { new: true }
    );
    if (!task) return res.status(404).json({ success: false, message: "Task not found." });

    return res.json({ success: true, task });
  } catch (err) {
    console.error("[Placement/adminUpdateTask]", err.message);
    return res.status(500).json({ success: false, message: "Task update failed." });
  }
};

/**
 * GET /placement/admin/funnel
 * Pipeline funnel analytics. Counts per CRM stage + dropout risk distribution.
 */
export const adminFunnelAnalytics = async (req, res) => {
  try {
    const STAGES = [
      "new_lead", "profile_pending", "outreach_ready", "applied",
      "shortlisted", "interview", "selected", "inactive",
    ];

    const [stageCounts, premiumCount, highRiskCount, totalJobs] = await Promise.all([
      PlacementProfile.aggregate([
        { $group: { _id: "$crmStage", count: { $sum: 1 } } },
      ]),
      PlacementProfile.countDocuments({ premiumPlacement: true }),
      PlacementProfile.countDocuments({ dropoutRiskScore: { $gte: 50 } }),
      PlacementJob.countDocuments({ isActive: true }),
    ]);

    const stageMap = Object.fromEntries(stageCounts.map((s) => [s._id, s.count]));
    const funnel = STAGES.map((stage) => ({ stage, count: stageMap[stage] || 0 }));
    const total = funnel.reduce((s, r) => s + r.count, 0);

    return res.json({
      success: true,
      funnel,
      total,
      premiumCount,
      highRiskCount,
      activeJobs: totalJobs,
    });
  } catch (err) {
    console.error("[Placement/adminFunnelAnalytics]", err.message);
    return res.status(500).json({ success: false, message: "Analytics failed." });
  }
};

/**
 * POST /placement/jobs/:id/report
 * Student reports a job as spam/fake.
 * Anti-Spam Auto-Takedown: if views > 10 AND (reports / views) >= 0.80,
 * status is automatically set to 'under_review', hiding the job instantly.
 */
export const reportJob = async (req, res) => {
  try {
    const jobId = toObjectId(req.params.id);
    if (!jobId) return res.status(400).json({ success: false, message: "Invalid job ID." });

    const job = await PlacementJob.findByIdAndUpdate(
      jobId,
      { $inc: { reports: 1 } },
      { new: true, select: "reports views status" }
    );
    if (!job) return res.status(404).json({ success: false, message: "Job not found." });

    // 80% anti-spam takedown rule
    let autoFlagged = false;
    if (job.views > 10 && job.reports / job.views >= 0.8 && job.status === 'active') {
      await PlacementJob.findByIdAndUpdate(jobId, { $set: { status: 'under_review' } });
      autoFlagged = true;
      console.warn(`[Placement/reportJob] Job ${jobId} auto-flagged under_review (${job.reports}/${job.views} reports).`);
    }

    return res.json({
      success:     true,
      message:     "Report submitted. Thank you for helping keep the platform safe.",
      autoFlagged,
    });
  } catch (err) {
    console.error("[Placement/reportJob]", err.message);
    return res.status(500).json({ success: false, message: "Report failed." });
  }
};

/**
 * POST /placement/hr/jobs
 * External HR / partner job submission.
 *
 * SECURITY HARD WALL: `isGovt` and `officialApplyLink` are NEVER accepted from
 * this endpoint.  Government agencies do not post on third-party apps.
 * Accepting HR-submitted Govt flags would expose AIPC to impersonation lawsuits
 * and Play Store policy violations.  These fields are silently stripped even if
 * present in the request body — there is no way for an external caller to set them.
 */
export const hrPostJob = async (req, res) => {
  try {
    const submittedBy = req.user?._id || req.user?.id;
    const {
      title, company, role, location, salary, description,
      examCategories, qualifications, applyUrl, applyEmail,
      expiresAt, source, recruiterHR,
      requiredTestCategory, minPassingScore,
      // ── Blocked fields — intentionally destructured and discarded ──────────
      // eslint-disable-next-line no-unused-vars
      isGovt: _isGovt,
      // eslint-disable-next-line no-unused-vars
      officialApplyLink: _officialApplyLink,
      // eslint-disable-next-line no-unused-vars
      isFeatured: _isFeatured,
      // eslint-disable-next-line no-unused-vars
      status: _status,
    } = req.body;

    if (!title || !company) {
      return res.status(400).json({ success: false, message: "title and company are required." });
    }

    const job = await PlacementJob.create({
      title:       String(title).trim().slice(0, 200),
      company:     String(company).trim().slice(0, 120),
      role:        role        ? String(role).trim().slice(0, 100)        : undefined,
      location:    location    ? String(location).trim().slice(0, 100)    : undefined,
      salary:      salary      ? String(salary).trim().slice(0, 60)       : undefined,
      description: description ? String(description).trim().slice(0, 2000): undefined,
      examCategories: Array.isArray(examCategories) ? examCategories.slice(0, 10) : [],
      qualifications: Array.isArray(qualifications) ? qualifications.slice(0, 10) : [],
      applyUrl:    applyUrl   ? String(applyUrl).trim().slice(0, 600)   : undefined,
      applyEmail:  applyEmail ? String(applyEmail).trim().slice(0, 200) : undefined,
      expiresAt:   expiresAt  ? new Date(expiresAt) : undefined,
      source:      source ? String(source).trim().slice(0, 100) : "hr_submission",
      recruiterHR: recruiterHR ? String(recruiterHR).trim().slice(0, 120) : undefined,
      requiredTestCategory: requiredTestCategory ? String(requiredTestCategory).trim().slice(0, 100) : undefined,
      minPassingScore:      minPassingScore != null ? Number(minPassingScore) : undefined,
      createdBy:   submittedBy,
      hrId:        submittedBy,      // ATS ownership — scopes applicant queries
      // ── SECURITY WALL: isGovt always false; never settable by HR ──────────
      isGovt:            false,
      officialApplyLink: undefined,
      isFeatured:        false,
      status:            'active',
    });

    return res.status(201).json({ success: true, job });
  } catch (err) {
    console.error("[Placement/hrPostJob]", err.message);
    return res.status(500).json({ success: false, message: "Job submission failed." });
  }
};

/**
 * GET /placement/hr/jobs/:id/applicants
 * Returns all applications for a specific job owned by this HR.
 * Includes student name, photo, examScore and current status.
 * Fetched ONCE by the Kanban dashboard; all status moves are local after that.
 */
export const hrGetApplicants = async (req, res) => {
  try {
    const hrId  = req.user?._id || req.user?.id;
    const jobId = toObjectId(req.params.id);
    if (!jobId) return res.status(400).json({ success: false, message: "Invalid job ID." });

    // Security: confirm this job belongs to the requesting HR
    const job = await PlacementJob.findOne({ _id: jobId, hrId }).select("title company").lean();
    if (!job) return res.status(403).json({ success: false, message: "Job not found or access denied." });

    // Single indexed query — no full collection scan on a 1GB VPS
    const applications = await PlacementApplication.find({ jobId })
      .select("studentId examScore status note statusUpdatedAt createdAt")
      .sort({ createdAt: -1 })
      .lean();

    // Hydrate student info in one batch query
    const studentIds = applications.map((a) => a.studentId);
    const students   = await User.find({ _id: { $in: studentIds } })
      .select("name email photoUrl phone profile")
      .lean();
    const studentMap = Object.fromEntries(students.map((u) => [String(u._id), u]));

    const applicants = applications.map((a) => ({
      ...a,
      student: studentMap[String(a.studentId)] || null,
    }));

    return res.json({ success: true, job, applicants });
  } catch (err) {
    console.error("[Placement/hrGetApplicants]", err.message);
    return res.status(500).json({ success: false, message: "Failed to load applicants." });
  }
};

/**
 * PUT /placement/hr/applicants/:applicationId/status
 * HR moves a candidate to a new ATS stage.
 * Triggers a push nudge to the student when moved to 'shortlisted' or 'interviewed'.
 * 1GB VPS: this is the ONLY API call the Kanban UI makes after initial load.
 */
export const hrUpdateApplicationStatus = async (req, res) => {
  try {
    const hrId  = req.user?._id || req.user?.id;
    const { status, note } = req.body;

    const VALID = ["applied", "shortlisted", "interviewed", "hired", "rejected"];
    if (!VALID.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status." });
    }

    // Find application and verify ownership through the denormalized hrId
    const app = await PlacementApplication.findOne({
      _id:  toObjectId(req.params.applicationId),
      hrId,
    });
    if (!app) return res.status(403).json({ success: false, message: "Application not found or access denied." });

    const prevStatus = app.status;
    app.status          = status;
    app.statusUpdatedAt = new Date();
    app.nudgeSent       = false;
    if (note) app.note  = String(note).trim().slice(0, 1000);
    await app.save();

    // ── Auto-Nudge Integration ────────────────────────────────────────────
    // Fire-and-forget push notifications for pipeline milestones.
    // Only triggers on forward moves to shortlisted / interviewed.
    if (
      (status === "shortlisted" || status === "interviewed") &&
      prevStatus !== status
    ) {
      const job = await PlacementJob.findById(app.jobId).select("title company").lean();
      const roleLabel = job ? `${job.title} at ${job.company}` : "a job";

      const nudgeMap = {
        shortlisted:  { title: "You've been Shortlisted!", body: `Good news! You have been shortlisted for ${roleLabel}. Check your placement dashboard.` },
        interviewed:  { title: "Interview Invitation",     body: `Congratulations! ${job?.company || "A company"} has moved you to the interview stage for ${roleLabel}.` },
      };

      const { title: nTitle, body: nBody } = nudgeMap[status];
      sendAIPCNotification(
        app.studentId,
        nTitle,
        nBody,
        { type: "placement_ats", link: "/(tabs)/placement", status }
      )
        .then(() => PlacementApplication.findByIdAndUpdate(app._id, { $set: { nudgeSent: true } }).exec())
        .catch((e) => console.error("[Placement/hrUpdateStatus] nudge error:", e.message));
    }

    return res.json({ success: true, applicationId: app._id, status: app.status });
  } catch (err) {
    console.error("[Placement/hrUpdateApplicationStatus]", err.message);
    return res.status(500).json({ success: false, message: "Status update failed." });
  }
};

/**
 * GET /placement/hr/jobs
 * List all jobs posted by this HR, with applicant counts per stage.
 */
export const hrListMyJobs = async (req, res) => {
  try {
    const hrId = req.user?._id || req.user?.id;
    const jobs = await PlacementJob.find({ hrId })
      .sort({ postedAt: -1 })
      .select("title company role location status postedAt applyCount requiredTestCategory minPassingScore")
      .lean();

    // Aggregate applicant counts per job in one query
    const jobIds = jobs.map((j) => j._id);
    const counts = await PlacementApplication.aggregate([
      { $match: { jobId: { $in: jobIds } } },
      { $group: { _id: { jobId: "$jobId", status: "$status" }, count: { $sum: 1 } } },
    ]);

    // Build a map: jobId → { applied: N, shortlisted: N, ... }
    const countMap = {};
    for (const c of counts) {
      const jid = String(c._id.jobId);
      if (!countMap[jid]) countMap[jid] = {};
      countMap[jid][c._id.status] = c.count;
    }

    const enriched = jobs.map((j) => ({
      ...j,
      applicantCounts: countMap[String(j._id)] || {},
    }));

    return res.json({ success: true, jobs: enriched });
  } catch (err) {
    console.error("[Placement/hrListMyJobs]", err.message);
    return res.status(500).json({ success: false, message: "Failed to load jobs." });
  }
};

/**
 * POST /placement/admin/jobs
 * Create a new curated job listing.
 * Only admins reach this handler. `isGovt` and `officialApplyLink` are
 * exclusively settable here.
 */
export const adminCreateJob = async (req, res) => {
  try {
    const adminId = req.user?._id || req.user?.id;
    const {
      title, company, role, location, salary, description,
      examCategories, qualifications, applyUrl, applyEmail,
      expiresAt, isFeatured, isGovt, officialApplyLink, source, recruiterHR,
    } = req.body;

    if (!title || !company) {
      return res.status(400).json({ success: false, message: "title and company are required." });
    }

    // Govt jobs must have an officialApplyLink — warn but don't block
    if (isGovt && !officialApplyLink) {
      console.warn("[Placement/adminCreateJob] isGovt=true but no officialApplyLink provided.");
    }

    const job = await PlacementJob.create({
      title:       String(title).trim().slice(0, 200),
      company:     String(company).trim().slice(0, 120),
      role:        role        ? String(role).trim().slice(0, 100)        : undefined,
      location:    location    ? String(location).trim().slice(0, 100)    : undefined,
      salary:      salary      ? String(salary).trim().slice(0, 60)       : undefined,
      description: description ? String(description).trim().slice(0, 2000): undefined,
      examCategories: Array.isArray(examCategories) ? examCategories.slice(0, 10) : [],
      qualifications: Array.isArray(qualifications) ? qualifications.slice(0, 10) : [],
      applyUrl:          applyUrl          ? String(applyUrl).trim().slice(0, 600)          : undefined,
      applyEmail:        applyEmail        ? String(applyEmail).trim().slice(0, 200)        : undefined,
      officialApplyLink: officialApplyLink ? String(officialApplyLink).trim().slice(0, 600) : undefined,
      expiresAt:   expiresAt  ? new Date(expiresAt) : undefined,
      isFeatured:  !!isFeatured,
      isGovt:      !!isGovt,
      source:      source ? String(source).trim().slice(0, 100) : "manual",
      recruiterHR: recruiterHR ? String(recruiterHR).trim().slice(0, 120) : undefined,
      createdBy:   adminId,
    });

    return res.status(201).json({ success: true, job });
  } catch (err) {
    console.error("[Placement/adminCreateJob]", err.message);
    return res.status(500).json({ success: false, message: "Job creation failed." });
  }
};

/**
 * PATCH /placement/admin/jobs/:id
 * Update or toggle a job listing.
 */
export const adminUpdateJob = async (req, res) => {
  try {
    // isGovt and officialApplyLink are intentionally in this admin-only list.
    // They must NEVER appear in hrPostJob or any student-facing update route.
    const allowed = ["title", "company", "role", "location", "salary", "description",
                     "examCategories", "qualifications", "applyUrl", "applyEmail",
                     "officialApplyLink", "isActive", "isFeatured", "isGovt",
                     "status", "expiresAt", "source", "recruiterHR"];
    const $set = {};
    for (const f of allowed) {
      if (req.body[f] !== undefined) $set[f] = req.body[f];
    }

    const job = await PlacementJob.findByIdAndUpdate(
      req.params.id,
      { $set },
      { new: true }
    );
    if (!job) return res.status(404).json({ success: false, message: "Job not found." });

    return res.json({ success: true, job });
  } catch (err) {
    console.error("[Placement/adminUpdateJob]", err.message);
    return res.status(500).json({ success: false, message: "Job update failed." });
  }
};

/**
 * DELETE /placement/admin/jobs/:id
 */
export const adminDeleteJob = async (req, res) => {
  try {
    await PlacementJob.findByIdAndDelete(req.params.id);
    return res.json({ success: true, message: "Job deleted." });
  } catch (err) {
    console.error("[Placement/adminDeleteJob]", err.message);
    return res.status(500).json({ success: false, message: "Delete failed." });
  }
};

/**
 * GET /placement/admin/jobs
 * List all jobs for admin management.
 */
export const adminListJobs = async (req, res) => {
  try {
    const { active, page = 1 } = req.query;
    const filter = {};
    if (active === "true")  filter.isActive = true;
    if (active === "false") filter.isActive = false;

    const skip = (Math.max(1, Number(page)) - 1) * 30;
    const [jobs, total] = await Promise.all([
      PlacementJob.find(filter).sort({ postedAt: -1 }).skip(skip).limit(30).lean(),
      PlacementJob.countDocuments(filter),
    ]);

    return res.json({ success: true, jobs, total, page: Number(page) });
  } catch (err) {
    console.error("[Placement/adminListJobs]", err.message);
    return res.status(500).json({ success: false, message: "Failed to load jobs." });
  }
};

/**
 * POST /placement/admin/dropout-scan
 * Scan all profiles for dropout risk and auto-create rescue tasks.
 * Safe to run multiple times — skips students with recent rescue task.
 */
export const adminDropoutScan = async (req, res) => {
  try {
    const adminId = req.user?._id || req.user?.id;

    // Students silent for 7+ days with no rescue task in last 7 days
    const cutoff = new Date(Date.now() - 7 * 86_400_000);
    const profiles = await PlacementProfile.find({
      lastActiveAt:   { $lt: cutoff },
      crmStage:       { $nin: ["selected", "inactive"] },
      dropoutRescueSentAt: { $not: { $gt: new Date(Date.now() - 7 * 86_400_000) } },
    })
      .select("userId lastActiveAt crmStage dropoutRiskScore")
      .limit(200)
      .lean();

    let created = 0;
    const tasks = [];
    const now   = new Date();

    for (const p of profiles) {
      const risk = computeDropoutRisk(p);
      if (risk < 25) continue;

      const daysSilent = Math.floor((now - new Date(p.lastActiveAt)) / 86_400_000);

      tasks.push({
        studentId:       p.userId,
        createdBy:       adminId,
        assignedTo:      adminId,
        taskType:        "dropout_rescue",
        title:           `Dropout rescue — silent ${daysSilent} day(s)`,
        note:            `Risk score: ${risk}. Current stage: ${p.crmStage}. Last active: ${new Date(p.lastActiveAt).toDateString()}.`,
        priority:        risk >= 75 ? "urgent" : risk >= 50 ? "high" : "medium",
        isAutoGenerated: true,
      });
      created++;
    }

    if (tasks.length > 0) {
      await PlacementTask.insertMany(tasks, { ordered: false });

      // Mark rescue sent
      const userIds = tasks.map((t) => t.studentId);
      await PlacementProfile.updateMany(
        { userId: { $in: userIds } },
        { $set: { dropoutRescueSentAt: now, dropoutRescueSent: true } }
      );
    }

    return res.json({ success: true, created, scanned: profiles.length });
  } catch (err) {
    console.error("[Placement/adminDropoutScan]", err.message);
    return res.status(500).json({ success: false, message: "Dropout scan failed." });
  }
};

/**
 * PATCH /placement/admin/students/:id/premium
 * Toggle premium placement for a student.
 */
export const adminTogglePremium = async (req, res) => {
  try {
    const profile = await PlacementProfile.findById(req.params.id)
      .select("premiumPlacement premiumActivatedAt");
    if (!profile) return res.status(404).json({ success: false, message: "Profile not found." });

    profile.premiumPlacement   = !profile.premiumPlacement;
    profile.premiumActivatedAt = profile.premiumPlacement ? new Date() : undefined;
    await profile.save();

    return res.json({ success: true, premiumPlacement: profile.premiumPlacement });
  } catch (err) {
    console.error("[Placement/adminTogglePremium]", err.message);
    return res.status(500).json({ success: false, message: "Toggle failed." });
  }
};
