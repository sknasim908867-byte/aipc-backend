import mongoose from "mongoose";

export async function connectDB(uri) {
  try {
    if (!uri) {
      console.error("❌ MongoDB URI missing!");
      process.exit(1);
    }

    // Avoid multiple connections
    if (mongoose.connection.readyState >= 1) {
      console.log("⚡ MongoDB already connected");
      return;
    }

    await mongoose.connect(uri, { dbName: "aipc" });
    console.log("✅ MongoDB connected");
  } catch (err) {
    console.error("❌ MongoDB connection error:", err.message);
    process.exit(1);
  }
}
