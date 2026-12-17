/**
 * Smoke test: gradeExamSubmission across marking schemes (production DB).
 * Run: node scripts/test-grading-marking-schemes.mjs
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import zlib from 'zlib';
import { promisify } from 'util';

const gunzip = promisify(zlib.gunzip);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const { gradeExamSubmission } = await import('../controllers/examController.js');
const Question = (await import('../models/Question.js')).default;
const QuestionBank = (await import('../models/QuestionBank.js')).default;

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

const SCHEMES = [
  { name: 'NTA 4+1', marksPerQuestion: 4, negativeMarks: 1 },
  { name: 'Practice 2+0', marksPerQuestion: 2, negativeMarks: 0 },
  { name: 'High 5+2', marksPerQuestion: 5, negativeMarks: 2 },
  { name: 'Custom 1+0.25', marksPerQuestion: 1, negativeMarks: 0.25 },
];

function pickCorrectKey(q) {
  const opts = q.options || [];
  const idx = opts.findIndex((o) => o.isCorrect === true || o.isCorrect === 1 || o.isCorrect === 'true');
  if (idx >= 0) {
    const o = opts[idx];
    return String(o.id || o._id || `opt${idx + 1}`);
  }
  return String(q.correctOption || q.correctAnswer || q.answer || 'opt1');
}

function pickWrongKey(q) {
  const correct = pickCorrectKey(q);
  const opts = q.options || [];
  for (let i = 0; i < opts.length; i++) {
    const k = String(opts[i].id || opts[i]._id || `opt${i + 1}`);
    if (k !== correct) return k;
  }
  return 'opt2';
}

function qId(q) {
  return String(q._id || q.id || '');
}

async function fetchR2Questions(fileUrl) {
  const keyMatch = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/);
  if (!keyMatch) throw new Error('Bad fileUrl: ' + fileUrl);
  const fileKey = keyMatch[0];
  const altKey = fileKey.endsWith('.json.gz') ? fileKey.replace(/\.gz$/, '') : `${fileKey}.gz`;
  let rawBuffer = null;
  let usedKey = null;
  for (const key of [fileKey, altKey]) {
    try {
      const response = await r2.send(new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
      }));
      const chunks = [];
      for await (const chunk of response.Body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      rawBuffer = Buffer.concat(chunks);
      usedKey = key;
      break;
    } catch (err) {
      if (err.name !== 'NoSuchKey' && err.$metadata?.httpStatusCode !== 404) throw err;
    }
  }
  if (!rawBuffer) throw new Error('R2 key not found');
  let jsonBuffer = rawBuffer;
  if (usedKey.endsWith('.gz')) {
    try { jsonBuffer = await gunzip(rawBuffer); } catch { jsonBuffer = rawBuffer; }
  }
  const parsed = JSON.parse(jsonBuffer.toString('utf-8'));
  return [
    ...(parsed.sections?.flatMap((s) => s.questions || []) || []),
    ...(parsed.questions || []),
  ];
}

async function loadTestContext() {
  const fromQ = await Question.find({ 'options.0': { $exists: true } })
    .select('_id id options correctOption correctAnswer answer')
    .limit(5)
    .lean();
  if (fromQ.length >= 2) {
    return { questions: fromQ.slice(0, 3), bankId: null, source: 'Question collection' };
  }

  const bank = await QuestionBank.findOne({ fileUrl: { $exists: true, $ne: '' } })
    .select('_id fileUrl title')
    .lean();
  if (!bank?.fileUrl || !r2) {
    throw new Error('No Question docs and no R2 bank available');
  }
  const questions = (await fetchR2Questions(bank.fileUrl)).filter((q) => qId(q));
  if (questions.length < 2) {
    throw new Error('R2 bank has too few questions: ' + questions.length);
  }
  return {
    questions: questions.slice(0, 3),
    bankId: String(bank._id),
    source: `R2 bank ${bank._id} (${questions.length} Qs)`,
  };
}

function buildAnswers(questions) {
  const [q0, q1, q2] = questions;
  return [
    { questionId: qId(q0), selectedOptionId: pickCorrectKey(q0), timeTaken: 10 },
    { questionId: qId(q1), selectedOptionId: pickWrongKey(q1), timeTaken: 8 },
    { questionId: qId(q2 || q1), selectedOptionId: null, timeTaken: 0 },
  ];
}

async function main() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
  console.log('Mongo connected');

  const ctx = await loadTestContext();
  console.log('Test source:', ctx.source);
  const answers = buildAnswers(ctx.questions);

  const fakeStudent = 'grading-smoke-' + Date.now();
  let passed = 0;
  let failed = 0;

  for (const scheme of SCHEMES) {
    try {
      const graded = await gradeExamSubmission({
        studentId: fakeStudent,
        bankId: ctx.bankId,
        answers,
        evaluateMarked: true,
        timeTakenSeconds: 25,
        marksPerQuestion: scheme.marksPerQuestion,
        negativeMarks: scheme.negativeMarks,
      });

      const hasResults = Array.isArray(graded.detailedResults) && graded.detailedResults.length >= 3;
      const hasCorrectOptionId = graded.detailedResults?.every(
        (r) => r.correctOptionId != null && String(r.correctOptionId).trim() !== '',
      );
      const hasSolutionField = graded.detailedResults?.every((r) => 'solution' in r);
      const expected = scheme.marksPerQuestion - scheme.negativeMarks;
      const scoreOk = Math.abs(graded.score - expected) < 0.01;
      const countsOk =
        graded.correctCount === 1 &&
        graded.wrongCount === 1 &&
        graded.unattemptedCount === 1;

      if (hasResults && hasCorrectOptionId && hasSolutionField && scoreOk && countsOk) {
        console.log(
          `✅ ${scheme.name}: score=${graded.score} (exp ${expected}) ` +
          `C=${graded.correctCount} W=${graded.wrongCount} S=${graded.unattemptedCount} ` +
          `correctOptionId=${graded.detailedResults[0].correctOptionId}`,
        );
        passed++;
      } else {
        console.log(`❌ ${scheme.name}:`, {
          hasResults, hasCorrectOptionId, hasSolutionField, scoreOk, countsOk,
          score: graded.score, expected,
          correctCount: graded.correctCount, wrongCount: graded.wrongCount, unattemptedCount: graded.unattemptedCount,
        });
        failed++;
      }
    } catch (e) {
      console.log(`❌ ${scheme.name}: ERROR`, e.message);
      failed++;
    }
  }

  await mongoose.disconnect();
  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
