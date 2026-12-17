import 'dotenv/config';
import { runPredictiveMcqPipeline } from '../services/predictiveMcqPipeline.js';

const wizard = {
  targetExam: 'General Competitive Exam',
  subject: 'Radiotherapy anatomy',
  targetYear: 2027,
  questionCount: 50,
  topicScope: 'full_syllabus',
  topics: [],
  preparationPhase: 'foundation',
  difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
  questionTypes: ['single'],
};
const t0 = Date.now();
const out = await runPredictiveMcqPipeline({ wizard, targetCount: 50 });
const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`Pipeline OK: ${out.questions?.length || 0} questions in ${sec}s (batches: ${out.qualityReport?.generationBatches})`);
