// ======================================================
//  AIPC BACKEND SERVER (Ultra Optimized Enterprise Build)
//  Author: Nasim Bhay
//  Version: 2025.11 (Cloudflare + Oracle Edition - Stable)
// ======================================================

import express from "express";
import mongoose from "mongoose";
import dotenv from "dotenv";
import cors from "cors";
import compression from "compression";
import fs from "fs-extra";
import multer from "multer";
import path from "path";

// Custom Imports
import cacheRoutes from "./routes/cacheRoutes.js";
import { HybridCache } from "./hybrid-cache.config.js";
import { HybridDB } from "./services/hybridDB.js";
import { testOracle, safeOracleQuery } from "./oracle.config.js";
import userRoutes from "./routes/userRoutes.js";
import User from "./models/userModel.js";

// ======================================================
//  Load Environment Variables
// ======================================================
const externalEnvPath = "/var/www/aipc/.env";
const usedEnvPath = fs.existsSync(externalEnvPath) ? externalEnvPath : ".env";
dotenv.config({ path: usedEnvPath });
console.log(" Environment variables loaded successfully!");

// ======================================================
//  Initialize Express App
// ======================================================
const app = express();
app.disable("x-powered-by");

// ======================================================
//  SECURITY + CORS CONFIG ( Fixed for Production)
// ======================================================
const allowedOrigins = (
  process.env.ALLOWED_ORIGINS ||
  "https://aipcportal.in,https://www.aipcportal.in,http://localhost:5173"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.set("trust proxy", true);

app.use((req, res, next) => {
  //  Fixed undefined Origin issue
  if (req.headers.origin) {
    res.header("Access-Control-Allow-Origin", req.headers.origin);
  }
  res.header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.header("Access-Control-Allow-Credentials", "true");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

//  Safer CORS middleware
app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  })
);

//  FIXED: Express 5 wildcard path issue
app.options(/.*/, cors());

app.use(express.json({ limit: process.env.MAX_PAYLOAD_SIZE || "10mb" }));
app.use(compression());
console.log(" Speed Boost: Keep-Alive + Compression Enabled");

// ======================================================
//  KEEP-ALIVE + CACHE HEADERS
// ======================================================
app.use((req, res, next) => {
  res.setHeader("Connection", "keep-alive");
  if (
    req.url.startsWith("/api/") ||
    ["POST", "PUT", "DELETE", "PATCH"].includes(req.method)
  ) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  } else {
    res.setHeader("Cache-Control", "public, max-age=120, s-maxage=120");
  }
  next();
});

// ======================================================
//  Quiet Bot Probes
// ======================================================
app.get(["/favicon.ico", "/robots.txt", "/sitemap.xml", "/.well-known/security.txt"], (_req, res) =>
  res.sendStatus(204)
);

// ======================================================
//  PUBLIC UPLOADS FOLDER (static access)
// ======================================================
const baseUploadDir = "/var/www/aipcportal/uploads";
const photoDir = path.join(baseUploadDir, "photos");
const resumeDir = path.join(baseUploadDir, "resumes");

fs.ensureDirSync(photoDir);
fs.ensureDirSync(resumeDir);
app.use("/uploads", express.static(baseUploadDir));

// ======================================================
//  MULTER CONFIG (100KB limit, validation)
// ======================================================
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (file.fieldname === "resume") cb(null, resumeDir);
    else cb(null, photoDir);
  },
  filename: (req, file, cb) => {
    const unique = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "application/pdf"];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error("Only JPG, PNG, or PDF allowed"), false);
    }
    cb(null, true);
  },
});

// ======================================================
//  UPLOAD ENDPOINTS
// ======================================================
app.post("/api/upload/photo", upload.single("photo"), async (req, res) => {
  try {
    if (!req.file)
      return res.status(400).json({ success: false, message: "No file uploaded" });

    const fileUrl = `https://api.aipcportal.in/uploads/photos/${req.file.filename}`;

    if (req.headers["x-user-id"]) {
      await User.findByIdAndUpdate(req.headers["x-user-id"], { photoUrl: fileUrl });
    }

    res.json({
      success: true,
      message: "Profile photo uploaded successfully!",
      fileUrl,
    });
  } catch (err) {
    console.error("Upload error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post("/api/upload/resume", upload.single("resume"), (req, res) => {
  if (!req.file)
    return res.status(400).json({ success: false, message: "No file uploaded" });

  const fileUrl = `https://api.aipcportal.in/uploads/resumes/${req.file.filename}`;
  res.json({
    success: true,
    message: "Resume uploaded successfully!",
    fileUrl,
  });
});

// ======================================================
//  API ROUTES ( fixed for Nginx & frontend /api prefix)
// ======================================================
app.use("/api/users", userRoutes);
app.use("/api/cache", cacheRoutes);

// ======================================================
//  ROOT ROUTE
// ======================================================
app.get("/", (_req, res) => {
  res
    .status(200)
    .send("AIPC Backend Running Successfully (Ultra Optimized <1 ms)");
});

// ======================================================
//  CONNECT TO MONGODB
// ======================================================
mongoose
  .connect(process.env.MONGO_URI, {
    maxPoolSize: Number(process.env.CONNECTION_POOL_SIZE || 20),
    serverSelectionTimeoutMS: 8000,
    socketTimeoutMS: 20000,
  })
  .then(() => console.log(" MongoDB Connected Successfully!"))
  .catch((err) => console.error(" MongoDB Connection Error:", err.message));

// ======================================================
//  START SERVER
// ======================================================
const PORT = Number(process.env.PORT || 5000);
app.listen(PORT, "0.0.0.0", async () => {
  console.log(` Server running at: http://0.0.0.0:${PORT}`);
  console.log("Ultra Optimized Mode Active (Target <1 ms API Response)");
  try {
    await testOracle();
    console.log(" Oracle startup self-test: OK");
  } catch (e) {
    console.error("Oracle startup self-test:", e?.message || e);
  }
});

export default app;

