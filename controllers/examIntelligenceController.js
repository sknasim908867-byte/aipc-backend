/**
 * GET /api/v1/ai/exam-intelligence?exam=&subject=&year=
 */
import {
  getExamIntelligence,
  buildSharpMcqContextText,
} from '../services/examIntelligenceService.js';
import { isEmbeddingEnabled } from '../services/embeddingService.js';

export const getExamIntelligenceHandler = async (req, res) => {
  try {
    const exam = String(req.query.exam || req.query.targetExam || '').trim();
    const subject = String(req.query.subject || '').trim();
    const targetYear = parseInt(String(req.query.year || req.query.targetYear), 10)
      || new Date().getFullYear() + 1;

    if (!exam) {
      return res.status(400).json({ success: false, message: 'exam query param is required.' });
    }

    const intelligence = await getExamIntelligence(exam, subject, targetYear);

    return res.json({
      success: true,
      intelligence,
      semanticSearchEnabled: isEmbeddingEnabled(),
      contextPreview: buildSharpMcqContextText(
        {
          targetExam: exam,
          subject,
          targetYear,
          topicScope: 'full_syllabus',
          questionCount: 50,
          questionTypes: ['single'],
          difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
        },
        intelligence,
      ).slice(0, 1200),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
  }
};
