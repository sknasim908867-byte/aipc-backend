/**
 * Cached PYQ analytics per exam+subject — hot/trending/alternate topics + weightage.
 */
import mongoose from 'mongoose';

const topicWeightSchema = new mongoose.Schema(
  {
    topic: { type: String, required: true },
    weightScore: { type: Number, default: 0 },
    pyqCount: { type: Number, default: 0 },
  },
  { _id: false },
);

const examPyqIntelligenceSchema = new mongoose.Schema(
  {
    examKey: { type: String, required: true, unique: true, index: true },
    examName: { type: String, default: '' },
    subject: { type: String, default: '' },
    board: { type: String, default: '' },
    pyqYearsCovered: { type: [Number], default: [] },
    topicWeightage: { type: [topicWeightSchema], default: [] },
    hotTopics: { type: [String], default: [] },
    trendingTopics: { type: [String], default: [] },
    alternateTopics: { type: [String], default: [] },
    examPatternNotes: { type: String, default: '' },
    lastComputedAt: { type: Date, default: null },
    source: { type: String, enum: ['seed', 'pyq_aggregate', 'manual'], default: 'seed' },
  },
  { timestamps: true },
);

export default mongoose.models.ExamPyqIntelligence
  || mongoose.model('ExamPyqIntelligence', examPyqIntelligenceSchema);
