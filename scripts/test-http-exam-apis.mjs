/**
 * HTTP smoke test: POST /exams/submit + POST /results/save (localhost on server).
 * Run: node scripts/test-http-exam-apis.mjs
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import path from 'path';
import { fileURLToPath } from 'url';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import zlib from 'zlib';
import { promisify } from 'util';

const gunzip = promisify(zlib.gunzip);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const User = (await import('../models/userModel.js')).default;
const QuestionBank = (await import('../models/QuestionBank.js')).default;
const Result = (await import('../models/resultModel.js')).default;

const PORT = Number(process.env.PORT) || 5000;
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const JWT_SECRET = process.env.JWT_SECRET;

const r2 = (process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY)
  ? new S3Client({
    region: 'auto',
    endpoint: process.env.R2_ENDPOINT,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  })
  : null;

function pickCorrectKey(q) {
  const opts = q.options || [];
  const idx = opts.findIndex((o) => o.isCorrect === true || o.isCorrect === 1);
  if (idx >= 0) return String(opts[idx].id || opts[idx]._id || `opt${idx + 1}`);
  return String(q.correctOption || q.correctAnswer || 'opt1');
}
function pickWrongKey(q) {
  const correct = pickCorrectKey(q);
  for (let i = 0; i < (q.options || []).length; i++) {
    const k = String(q.options[i].id || q.options[i]._id || `opt${i + 1}`);
    if (k !== correct) return k;
  }
  return 'opt2';
}
function qId(q) { return String(q._id || q.id || ''); }

async function fetchR2Questions(fileUrl) {
  const fileKey = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/)[0];
  const altKey = fileKey.endsWith('.json.gz') ? fileKey.replace(/\.gz$/, '') : `${fileKey}.gz`;
  let rawBuffer = null;
  let usedKey = null;
  for (const key of [fileKey, altKey]) {
    try {
      const response = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
      const chunks = [];
      for await (const chunk of response.Body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      rawBuffer = Buffer.concat(chunks);
      usedKey = key;
      break;
    } catch (e) { if (e.$metadata?.httpStatusCode !== 404 && e.name !== 'NoSuchKey') throw e; }
  }
  if (!rawBuffer) throw new Error('R2 not found');
  let jsonBuffer = rawBuffer;
  if (usedKey.endsWith('.gz')) { try { jsonBuffer = await gunzip(rawBuffer); } catch { jsonBuffer = rawBuffer; } }
  const parsed = JSON.parse(jsonBuffer.toString('utf-8'));
  return [...(parsed.sections?.flatMap((s) => s.questions || []) || []), ...(parsed.questions || [])];
}

async function api(method, urlPath, token, body) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function main() {
  if (!JWT_SECRET) throw new Error('JWT_SECRET missing');
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });

  const user = await User.findOne({ isBanned: { $ne: true }, role: { $in: ['student', 'user', 'admin'] } })
    .select('_id role tokenVersion')
    .lean()
    || await User.findOne({ isBanned: { $ne: true } }).select('_id role tokenVersion').lean();
  if (!user) throw new Error('No user in DB');
  const token = jwt.sign({ id: user._id, role: user.role || 'student', v: user.tokenVersion || 0 }, JWT_SECRET, { expiresIn: '1h' });

  const bank = await QuestionBank.findOne({ fileUrl: { $exists: true, $ne: '' } }).select('_id fileUrl title').lean();
  const questions = (await fetchR2Questions(bank.fileUrl)).filter((q) => qId(q)).slice(0, 3);
  const bankId = String(bank._id);
  const answers = [
    { questionId: qId(questions[0]), selectedOptionId: pickCorrectKey(questions[0]), timeTaken: 10 },
    { questionId: qId(questions[1]), selectedOptionId: pickWrongKey(questions[1]), timeTaken: 8 },
    { questionId: qId(questions[2]), selectedOptionId: null, timeTaken: 0 },
  ];

  let passed = 0;
  let failed = 0;
  const schemes = [
    { name: 'NTA 4+1', marksPerQuestion: 4, negativeMarks: 1, expected: 3 },
    { name: 'Practice 2+0', marksPerQuestion: 2, negativeMarks: 0, expected: 2 },
  ];

  console.log(`User: ${user._id} | Bank: ${bankId} | API: ${BASE}\n`);

  for (const scheme of schemes) {
    const sessionId = `http-smoke-${scheme.name.replace(/\s+/g, '-')}-${Date.now()}`;
    const submitRes = await api('POST', '/exams/submit', token, {
      bankId,
      answers,
      sessionId,
      title: `HTTP Smoke ${scheme.name}`,
      marksPerQuestion: scheme.marksPerQuestion,
      negativeMarks: scheme.negativeMarks,
      timeTakenSeconds: 30,
    });

    if (submitRes.status !== 200 || !submitRes.json.success) {
      console.log(`❌ ${scheme.name} /exams/submit:`, submitRes.status, submitRes.json);
      failed++;
      continue;
    }

    const score = parseFloat(submitRes.json.score);
    const resultId = submitRes.json.resultId;
    const detailRes = await api('GET', `/exams/result/${resultId}`, token);
    const rows = detailRes.json?.result?.detailedResults
      || detailRes.json?.data?.answers
      || detailRes.json?.answers
      || [];
    const hasCorrectOptionId = rows.length > 0 && rows.every((r) => r.correctOptionId != null);
    const hasSolution = rows.length > 0 && rows.every((r) => 'solution' in r);
    const scoreOk = Math.abs(score - scheme.expected) < 0.01;

    if (scoreOk && hasCorrectOptionId && hasSolution) {
      console.log(`✅ ${scheme.name} /exams/submit: score=${score} resultId=${resultId} rows=${rows.length}`);
      passed++;
    } else {
      console.log(`❌ ${scheme.name} /exams/submit:`, { score, expected: scheme.expected, scoreOk, hasCorrectOptionId, hasSolution, rows: rows.length });
      failed++;
    }
  }

  // saveLocalResult: send fake inflated client scores — server must re-grade
  const saveSession = `http-save-smoke-${Date.now()}`;
  const fakeDetailed = answers.map((a, idx) => ({
    qNo: idx + 1,
    questionId: a.questionId,
    selectedOptionId: a.selectedOptionId,
    isCorrect: true,
    score: 999,
    marksObtained: 999,
    status: 'correct',
  }));

  const saveRes = await api('POST', '/results/save', token, {
    sessionId: saveSession,
    title: 'HTTP saveLocalResult smoke',
    bankId,
    detailedResults: fakeDetailed,
    marksPerQuestion: 4,
    negativeMarks: 1,
    timeTakenSeconds: 20,
  });

  if (saveRes.status === 200 && saveRes.json.success) {
    const saved = await Result.findById(saveRes.json.resultId).select('score stats answers fullReportUrl').lean();
    const serverScore = saved?.score?.total;
    const serverCorrect = saved?.stats?.correct;
    // 1 correct, 1 wrong, 1 skip → score 3 (not 999*3)
    if (Math.abs(serverScore - 3) < 0.01 && serverCorrect === 1) {
      console.log(`✅ /results/save re-grade: score=${serverScore} (ignored client 999) correct=${serverCorrect}`);
      passed++;
    } else {
      console.log(`❌ /results/save re-grade: score=${serverScore} correct=${serverCorrect} (expected 3 / 1)`);
      failed++;
    }
  } else {
    console.log(`❌ /results/save:`, saveRes.status, saveRes.json);
    failed++;
  }

  await mongoose.disconnect();
  console.log(`\n=== HTTP: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
