import 'dotenv/config';
import { generateMcqsFromText } from '../services/aiGenerationService.js';

const n = Number(process.argv[2]) || 8;
const t0 = Date.now();
const rows = await generateMcqsFromText({
  text: 'Radiotherapy anatomy: linear accelerator, isocenter, beam modifiers, MLC, dose volume histogram.',
  requestedQuestions: n,
  targetExam: 'General Competitive Exam',
  pageRange: 'smoke-test',
});
const ms = Date.now() - t0;
console.log(`OK: ${rows?.length || 0} rows in ${ms}ms (${(ms / 1000).toFixed(1)}s)`);
