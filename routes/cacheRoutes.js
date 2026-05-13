// ==============================================
// 🔹 AIPC Cache Routes (Redis + Cloudflare KV)
// Author: Nasim Bhay ❤️
// ==============================================

import express from "express";
import { HybridCache } from "../hybrid-cache.config.js";

const router = express.Router();

// ✅ Set cache
router.get("/set/:key/:value", async (req, res) => {
  try {
    const { key, value } = req.params;
    await HybridCache.set(key, value);
    res.send(`✅ Cached: ${key} = ${value}`);
  } catch (err) {
    console.error("❌ Cache SET route error:", err);
    res.status(500).send("❌ Cache Set Error");
  }
});

// ✅ Get cache
router.get("/get/:key", async (req, res) => {
  try {
    const { key } = req.params;
    const val = await HybridCache.get(key);
    if (val) return res.send(val);
    res.status(404).send("❌ Not Found");
  } catch (err) {
    console.error("❌ Cache GET route error:", err);
    res.status(500).send("❌ Cache Get Error");
  }
});

// ✅ Delete cache
router.get("/del/:key", async (req, res) => {
  try {
    const { key } = req.params;
    await HybridCache.del(key);
    res.send(`🗑️ Deleted cache: ${key}`);
  } catch (err) {
    console.error("❌ Cache DEL route error:", err);
    res.status(500).send("❌ Cache Delete Error");
  }
});

export default router;

