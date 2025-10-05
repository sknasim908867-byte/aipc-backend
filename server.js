// ------------------------------
// 🌍 Load Environment Variables
// ------------------------------
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import mongoose from "mongoose";
import userRoutes from "./routes/userRoutes.js"; // ✅ Keep only this import

// Resolve current directory path
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Absolute .env path (Windows safe)
const envPath = path.join("C:", "Users", "SK NASIM", "Desktop", "aipc-backend", ".env");

// Check .env exists
if (!fs.existsSync(envPath)) {
  console.error("❌ .env file not found at:", envPath);
  process.exit(1);
}

// Load environment variables
dotenv.config({ path: envPath });

// ------------------------------
// ⚙️ Initialize Express App
// ------------------------------
const app = express();
app.use(express.json());

// Debug Info
console.log("📄 Using .env file from:", envPath);
console.log("🔍 MONGO_URI =>", process.env.MONGO_URI ? "Loaded ✅" : "❌ Not Found!");

// ------------------------------
// 🧠 Connect to MongoDB
// ------------------------------
const connectDB = async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("✅ MongoDB Connected Successfully!");
  } catch (err) {
    console.error("❌ MongoDB Connection Error:", err.message);
    process.exit(1);
  }
};

// Call the function
connectDB();

// ------------------------------
// 📦 API Routes
// ------------------------------
app.use("/api/users", userRoutes); // ✅ Route registration here

// ------------------------------
// 🚀 Basic Test Route
// ------------------------------
app.get("/", (req, res) => {
  res.send("🚀 AIPC Backend Running Successfully!");
});

// ------------------------------
// 🌐 Start Express Server
// ------------------------------
const PORT = process.env.PORT || 5000;
app.listen(PORT, () =>
  console.log(`🌍 Server running at: http://localhost:${PORT}`)
);
