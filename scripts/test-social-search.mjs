import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

dotenv.config();

const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
if (!uri) {
  console.error('NO_MONGO_URI');
  process.exit(1);
}

await mongoose.connect(uri);
const User = (await import('../models/userModel.js')).default;
const u = await User.findOne({ isBanned: { $ne: true }, accountDeletedAt: null }).select('_id name').lean();
if (!u) {
  console.error('NO_USER');
  process.exit(1);
}

const token = jwt.sign({ id: u._id.toString() }, process.env.JWT_SECRET, { expiresIn: '1h' });
const base = process.argv[2] || 'http://127.0.0.1:5000';

for (const q of ['banking', 'ssc', 'test']) {
  const res = await fetch(`${base}/api/v1/social/search?q=${encodeURIComponent(q)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.json();
  const d = body.data || {};
  console.log(JSON.stringify({
    q,
    status: res.status,
    ok: body.success !== false,
    users: (d.users || []).length,
    posts: (d.posts || []).length,
    hashtags: (d.hashtags || []).length,
    sampleUser: d.users?.[0]?.name,
    sampleTag: d.hashtags?.[0]?.tag,
  }));
}

await mongoose.disconnect();
