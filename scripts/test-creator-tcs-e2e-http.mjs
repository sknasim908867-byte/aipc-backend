import http from 'node:http';
import express from 'express';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import creatorRoutes from '../routes/creatorRoutes.js';
import examRoutes from '../routes/examRoutes.js';
import bankRoutes from '../routes/bankRoutes.js';
import User from '../models/userModel.js';
import Creator from '../models/Creator.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorExamResult from '../models/CreatorExamResult.js';
import QuestionBank from '../models/QuestionBank.js';
import Result from '../models/resultModel.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(backendDir, '.env') });

async function main() {
  await mongoose.connect(process.env.MONGO_URI);

  const student = await User.findOne().select('_id name email photoUrl').lean();
  assert.ok(student, 'Need at least one student user in DB');
  const studentToken = jwt.sign(
    { id: String(student._id), _id: String(student._id), role: 'student' },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/v1/creators', creatorRoutes);
  app.use('/api/v1/exams', examRoutes);
  app.use('/api/v1/banks', bankRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const BASE = `http://127.0.0.1:${addr.port}/api/v1`;
  console.log(`[PASS] Express HTTP test harness booted at ${BASE}`);

  const uid = Date.now();
  const creator = await Creator.create({
    name: 'Test Educator',
    email: `e2e_creator_${uid}@example.com`,
    password: 'hashed_dummy_password_123',
    channelName: 'E2E Coaching Institute',
    creatorCode: `E2E${String(uid).slice(-5)}`,
    orgType: 'coaching',
    avatarUrl: 'https://aipcportal.in/logo512.png',
    tagline: 'Trusted E2E Branding Test',
    brandColor: '#0F62FE',
    isActive: true,
    isVerified: true,
    approvalStatus: 'approved',
  });

  const exam = await CreatorExam.create({
    creatorId: creator._id,
    creatorCode: creator.creatorCode,
    title: 'E2E TCS CBT Lock Test',
    subject: 'Physics',
    category: 'General',
    durationMinutes: 30,
    positiveMarks: 4,
    negativeMarks: 1,
    totalMarks: 8,
    totalQuestions: 2,
    passPercentage: 40,
    status: 'LIVE',
    showSolutions: true,
    allowRetake: true,
    questions: [
      {
        questionText: 'What is SI unit of force?',
        options: ['Newton', 'Joule', 'Watt', 'Pascal'],
        correctIndex: 0,
        explanation: 'Force is measured in Newton (N).',
        subject: 'Physics',
      },
      {
        questionText: 'Speed of light in vacuum approx?',
        options: ['3x10^6 m/s', '3x10^8 m/s', '3x10^5 m/s', '1.5x10^8 m/s'],
        correctIndex: 1,
        explanation: 'c ≈ 3 x 10^8 m/s.',
        subject: 'Physics',
      },
    ],
  });

  const bank = await QuestionBank.create({
    title: 'E2E Regular Bank',
    subject: 'Science',
    isPublished: true,
    isActive: true,
    createdBy: student._id,
    questions: [
      {
        text: '2 + 2 = ?',
        marks: 4,
        negativeMarks: 1,
        options: [
          { id: 'opt1', text: '3', isCorrect: false },
          { id: 'opt2', text: '4', isCorrect: true },
        ],
      },
    ],
  });

  let createdResultId = null;
  let createdBankResultId = null;

  try {
    // 1. Creator exam paper
    const getRes = await fetch(`${BASE}/creators/app/exams/${exam._id}`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.success, true);
    assert.equal(getJson.creatorBranding?.channelName, 'E2E Coaching Institute');
    assert.equal(getJson.creatorBranding?.avatarUrl, 'https://aipcportal.in/logo512.png');
    assert.equal(getJson.exam?.questions?.length, 2);
    console.log('[PASS] GET /creators/app/exams/:examId returns creatorBranding name + logo');

    // 2. Submit creator exam with proctoring violations (3 -> AUTO_SUBMITTED)
    const submitRes = await fetch(`${BASE}/creators/app/exams/${exam._id}/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({
        timeTakenSeconds: 45,
        integrity: {
          violations: 3,
          tabSwitches: 2,
          fullscreenExits: 1,
          autoSubmitted: true,
          lastReason: 'Tab switch test',
        },
        answers: [
          { questionId: getJson.exam.questions[0]._id, questionIndex: 0, selectedIndex: 0, timeTakenSec: 20 },
          { questionId: getJson.exam.questions[1]._id, questionIndex: 1, selectedIndex: 0, timeTakenSec: 25 },
        ],
      }),
    });
    assert.equal(submitRes.status, 201);
    const submitJson = await submitRes.json();
    assert.equal(submitJson.success, true);
    assert.equal(submitJson.result?.score, 3);
    assert.equal(submitJson.result?.creatorBranding?.channelName, 'E2E Coaching Institute');
    assert.equal(submitJson.result?.creatorBranding?.avatarUrl, 'https://aipcportal.in/logo512.png');
    assert.equal(submitJson.result?.integrity?.status, 'AUTO_SUBMITTED');
    assert.equal(submitJson.result?.integrity?.violations, 3);
    createdResultId = submitJson.result._id;
    console.log('[PASS] POST /creators/app/exams/:examId/submit scores +4-1=3, persists creatorBranding & AUTO_SUBMITTED integrity');

    // 3. Creator exam result detail
    const resDetail = await fetch(`${BASE}/creators/app/results/${createdResultId}`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(resDetail.status, 200);
    const detailJson = await resDetail.json();
    assert.equal(detailJson.result?.creatorBranding?.channelName, 'E2E Coaching Institute');
    assert.equal(detailJson.result?.creatorBranding?.avatarUrl, 'https://aipcportal.in/logo512.png');
    console.log('[PASS] GET /creators/app/results/:resultId returns creatorBranding name & logo');

    // 4. Regular QuestionBank exam submission with creatorBranding + integrity
    const bankSubmit = await fetch(`${BASE}/exams/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({
        bankId: String(bank._id),
        title: bank.title,
        timeTakenSeconds: 18,
        evaluateMarked: true,
        marksPerQuestion: 4,
        negativeMarks: 1,
        creatorBranding: {
          channelName: 'E2E Coaching Institute',
          avatarUrl: 'https://aipcportal.in/logo512.png',
          orgType: 'coaching',
          creatorCode: creator.creatorCode,
          isVerified: true,
        },
        integrity: {
          status: 'AUTO_SUBMITTED',
          signals: { violations: 3, tabSwitches: 2, fullscreenExits: 1, autoSubmitted: true },
        },
        answers: [
          {
            questionId: String(bank.questions[0]._id),
            selectedOptionId: 'opt2',
            isMarkedForReview: false,
            timeTaken: 18,
            marksPerQuestion: 4,
            negativeMarks: 1,
          },
        ],
      }),
    });
    assert.equal(bankSubmit.status, 200);
    const bankSubmitJson = await bankSubmit.json();
    assert.equal(bankSubmitJson.success, true);
    createdBankResultId = bankSubmitJson.resultId;

    const regularGet = await fetch(`${BASE}/exams/result/${createdBankResultId}`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(regularGet.status, 200);
    const regularGetJson = await regularGet.json();
    assert.equal(regularGetJson.result?.creatorBranding?.channelName, 'E2E Coaching Institute');
    assert.equal(regularGetJson.result?.creatorBranding?.avatarUrl, 'https://aipcportal.in/logo512.png');
    assert.equal(regularGetJson.result?.integrity?.status, 'AUTO_SUBMITTED');
    console.log('[PASS] POST /exams/submit + GET /exams/result/:id persists creatorBranding & integrity');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdResultId) await CreatorExamResult.deleteOne({ _id: createdResultId }).catch(() => {});
    if (createdBankResultId) await Result.deleteOne({ _id: createdBankResultId }).catch(() => {});
    await CreatorExam.deleteOne({ _id: exam._id }).catch(() => {});
    await QuestionBank.deleteOne({ _id: bank._id }).catch(() => {});
    await Creator.deleteOne({ _id: creator._id }).catch(() => {});
    await mongoose.disconnect();
  }
}

main().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
