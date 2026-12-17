import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { generateOnboardingDiagnosticQuestions } from '../services/onboardingDiagnosticService.js';

dotenv.config();

const uri = process.env.MONGO_URI?.trim();
if (!uri) {
  console.error('MONGO_URI missing');
  process.exit(1);
}

await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
console.log('MongoDB connected');

const t0 = Date.now();
const questions = await generateOnboardingDiagnosticQuestions({
  targetExam: 'Radiotherapy Technologist Recruitment (AIIMS / ESIC / State Health)',
  outputLanguage: 'Bengali',
  subject: 'Radiotherapy physics',
});
const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`Bengali onboarding: ${questions?.length || 0} questions in ${sec}s`);
if ((questions?.length || 0) < 13) {
  console.error('FAIL: need 13 questions');
  process.exit(1);
}
console.log('PASS');
await mongoose.disconnect();
process.exit(0);
