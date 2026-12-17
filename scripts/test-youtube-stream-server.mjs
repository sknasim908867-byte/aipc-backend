import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveYoutubeClassPlayback } from '../services/youtubeStreamService.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '..', '.env') });

const videoId = process.argv[2] || 'dQw4w9WgXcQ';
const started = Date.now();

async function connectMongo() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) return false;
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 8000,
    maxPoolSize: 3,
  });
  return true;
}

try {
  await connectMongo();
  const p = await resolveYoutubeClassPlayback(videoId);
  console.log(JSON.stringify({
    ok: true,
    videoId: p.videoId,
    qualityLabel: p.qualityLabel,
    durationSeconds: p.durationSeconds,
    title: p.title,
    streamKind: p.streamKind,
    streamPrefix: p.streamUrl.slice(0, 80),
    elapsedMs: Date.now() - started,
  }));
} catch (err) {
  console.log(JSON.stringify({
    ok: false,
    error: err.message,
    elapsedMs: Date.now() - started,
  }));
  process.exit(1);
} finally {
  await mongoose.disconnect().catch(() => {});
}
