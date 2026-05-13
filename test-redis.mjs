import { HybridCache } from "./hybrid-cache.config.js";

console.log("🔍 Testing Redis Connection...");
await HybridCache.ping();
console.log("✅ Test complete!");

