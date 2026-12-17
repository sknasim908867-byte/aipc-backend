import dotenv from 'dotenv';
dotenv.config({ path: '.env.production' });
import mongoose from 'mongoose';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { gunzipSync } from 'zlib';

const BANK_ID = process.argv[2] || '6a18dce9d3cab95ebd983553';
const FALLBACK = [
  'Which article of the Indian Constitution',
  'The SI unit of electric current is',
  'Who wrote the national anthem',
];
const sol = (q) => (typeof q?.solution === 'string' ? q.solution : String(q?.solution?.text || '')).trim();

const r2 = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

async function fetchR2(fileUrl) {
  const keyMatch = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/);
  if (!keyMatch) throw new Error('bad fileUrl');
  const fileKey = keyMatch[0];
  const altKey = fileKey.endsWith('.gz') ? fileKey.replace(/\.gz$/, '') : `${fileKey}.gz`;
  for (const key of [fileKey, altKey]) {
    try {
      const resp = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
      const chunks = [];
      for await (const chunk of resp.Body) chunks.push(Buffer.from(chunk));
      let buf = Buffer.concat(chunks);
      if (key.endsWith('.gz')) buf = gunzipSync(buf);
      return JSON.parse(buf.toString('utf8'));
    } catch (e) {
      if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) continue;
      throw e;
    }
  }
  throw new Error('R2 keys not found');
}

await mongoose.connect(process.env.MONGO_URI);
const b = await mongoose.connection.db.collection('questionbanks').findOne(
  { _id: new mongoose.Types.ObjectId(BANK_ID) },
  { projection: { title: 1, fileUrl: 1, config: 1, createdAt: 1, tags: 1 } },
);
const data = b?.fileUrl ? await fetchR2(b.fileUrl) : { questions: [] };
const qs = data.questions || [];
const fb = qs.filter((q) => FALLBACK.some((s) => String(q.text || '').includes(s))).length;
const q = qs.find((x) => sol(x).length > 40) || qs[0];
const opts = q?.options || [];
const ci = opts.findIndex((o) => o.isCorrect === true);

console.log(JSON.stringify({
  bank: { id: BANK_ID, title: b?.title, createdAt: b?.createdAt, config: b?.config },
  questionCount: qs.length,
  fallbackHits: fb,
  likelyFallback: fb >= 3,
  allFourOptions: qs.length ? qs.every((x) => (x.options || []).length === 4) : false,
  optionCounts: qs.map((x) => (x.options || []).length),
  mappingIssues: qs.filter((x) => {
    const o = x.options || [];
    return o.length !== 4 || o.findIndex((y) => y.isCorrect) < 0;
  }).length,
  sample: q ? {
    text: String(q.text).slice(0, 180),
    options: opts.map((o) => ({ id: o.id, text: String(o.text).slice(0, 50), isCorrect: o.isCorrect })),
    correctIdx: ci,
    correctOptionId: ci >= 0 ? opts[ci]?.id : null,
    solutionLength: sol(q).length,
    solutionPreview: sol(q).slice(0, 900),
    isFallbackStem: FALLBACK.some((s) => String(q.text || '').includes(s)),
  } : null,
}, null, 2));
await mongoose.disconnect();
