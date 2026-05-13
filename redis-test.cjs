// redis-test.js — Redis REST API quick test
require("dotenv").config();
const axios = require("axios");

(async () => {
  try {
    const url = process.env.REDIS_REST_URL + "/ping";
    console.log("🧠 Testing Redis:", url);

    const res = await axios.get(url, {
      headers: { Authorization: `Bearer ${process.env.REDIS_REST_TOKEN}` },
    });

    console.log("✅ Redis working:", res.status, res.data);
  } catch (err) {
    console.error("❌ Redis fail:");
    console.error("Status:", err.response?.status);
    console.error("Message:", err.message);
    console.error("Data:", err.response?.data);
  }
})();

