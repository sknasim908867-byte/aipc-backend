/**
 * PYQ intelligence — weightage algorithm, seed data, sharp AI context assembly.
 */
import ExamPyqIntelligence from '../models/ExamPyqIntelligence.js';
import PyqItem from '../models/PyqItem.js';
import { clampAiMcqQuestionCount } from '../constants/aiMcqLimits.js';

export function cleanExamDisplayName(raw) {
  return String(raw || '')
    .replace(/^others:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeExamKey(examName, subject = '') {
  const e = cleanExamDisplayName(examName).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const s = String(subject || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return s ? `${e}__${s}` : e;
}

/** Language rule for AI MCQ generation (onboarding + wizard). */
const APP_LANG_TO_AI_LABEL = {
  en: 'English',
  hi: 'Hindi',
  bn: 'Bengali',
  te: 'Telugu',
  ta: 'Tamil',
  mr: 'Marathi',
  gu: 'Gujarati',
  kn: 'Kannada',
  ml: 'Malayalam',
  pa: 'Punjabi',
  or: 'Odia',
  as: 'Assamese',
  ur: 'Urdu',
  sa: 'Sanskrit',
};

export function resolveWizardOutputLanguage(wizard, user) {
  const fromWizard = String(wizard?.outputLanguage || '').trim();
  if (fromWizard) return fromWizard;
  const pref = String(user?.preferredLanguage || '').trim();
  if (pref) return pref;
  const code = String(user?.appLanguage || 'en').trim().toLowerCase();
  return APP_LANG_TO_AI_LABEL[code] || APP_LANG_TO_AI_LABEL.en;
}

export function buildMcqOutputLanguageRule(outputLanguage, expectedCount = null) {
  const lang = String(outputLanguage || 'English').trim();
  if (!lang || lang.toLowerCase() === 'english') {
    return 'Write in clear English. Output ONLY valid JSON object {"questions":[...]}.';
  }
  const countHint = Number.isFinite(Number(expectedCount)) && Number(expectedCount) > 0
    ? `EXACTLY ${Math.trunc(Number(expectedCount))} `
    : 'ALL requested ';
  return [
    `Write ALL ${countHint}question stems, ALL four options, AND the explanation field in ${lang} using natural ${lang} native script.`,
    'Keep standard scientific/mathematical symbols, formulas, and official exam acronyms clear.',
    'Keep each explanation concise (2 short helpful sentences) so JSON completes cleanly without truncation.',
    'Return ONLY valid UTF-8 JSON object: {"questions":[...]} — non-empty strings, no markdown fences, correctAnswer = 0-based integer index.',
  ].join(' ');
}

const SEED_INTELLIGENCE = [
  {
    match: /neet|aiims|medical|mbbs|norcet|nursing|paramedical|jipmer|pgimer|wbhrb|gpat|pharm|bpt|ayush|ini-cet|fmge/i,
    data: {
      board: 'NMC / NTA / Health Boards',
      pyqYearsCovered: [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Human Physiology', weightScore: 14.2, pyqCount: 68 },
        { topic: 'Genetics & Evolution', weightScore: 11.5, pyqCount: 55 },
        { topic: 'Cell Biology', weightScore: 10.1, pyqCount: 48 },
        { topic: 'Organic & Physical Chemistry', weightScore: 9.4, pyqCount: 45 },
        { topic: 'Mechanics & Optics', weightScore: 8.8, pyqCount: 42 },
      ],
      hotTopics: ['Human Physiology', 'Genetics & Evolution', 'Cell Biology', 'Applied Healthcare'],
      trendingTopics: ['Molecular Basis of Inheritance', 'Biotechnology', 'Human Health & Disease'],
      alternateTopics: ['Plant Physiology', 'Ecology & Environment'],
      examPatternNotes: 'Medical/Healthcare pattern: single-correct NCERT/clinical application stems.',
    },
  },
  {
    match: /jee|gate|bitsat|wbjee|mht cet|eamcet|kcet|keam|viteee|srmjeee|tnea|polytechnic|jexpo|jeecup|drdo|isro|barc/i,
    data: {
      board: 'NTA / IIT / State CET',
      pyqYearsCovered: [2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Calculus & Differential Equations', weightScore: 14.0, pyqCount: 60 },
        { topic: 'Electrostatics & Current Electricity', weightScore: 12.5, pyqCount: 54 },
        { topic: 'Chemical Bonding & Thermodynamics', weightScore: 11.5, pyqCount: 48 },
        { topic: 'Coordinate Geometry & Vectors', weightScore: 10.2, pyqCount: 44 },
        { topic: 'Modern Physics & Core Engineering', weightScore: 9.5, pyqCount: 40 },
      ],
      hotTopics: ['Calculus', 'Electrostatics', 'Thermodynamics', 'Algebra & Coordinate Geometry'],
      trendingTopics: ['Semi-conductors', 'Coordination Compounds', 'Probability & Matrices'],
      alternateTopics: ['Rotational Mechanics', 'Electrochemistry'],
      examPatternNotes: 'Engineering/Technical pattern: multi-concept numerical & analytical MCQs.',
    },
  },
  {
    match: /cbse|icse|isc|wbbse|wbchse|madhyamik|board exam|class 10|class 12|bseb|sslc|puc|rbse|mpbse|nios|navodaya|jnvst|sainik|aissee|ntse|nmms|olympiad/i,
    data: {
      board: 'CBSE / State School Boards',
      pyqYearsCovered: [2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Mathematics & Problem Solving', weightScore: 22.0, pyqCount: 50 },
        { topic: 'Science & Core Concepts', weightScore: 22.0, pyqCount: 50 },
        { topic: 'English Grammar & Comprehension', weightScore: 18.0, pyqCount: 40 },
        { topic: 'Social Science / Humanities', weightScore: 18.0, pyqCount: 40 },
      ],
      hotTopics: ['Real-World Application', 'NCERT / Textbook Core Concepts', 'Formula Numericals'],
      trendingTopics: ['Competency-Based MCQs', 'Assertion-Reason Stems', 'Case-Study Questions'],
      alternateTopics: ['Grammar & Vocabulary', 'Data Interpretation'],
      examPatternNotes: 'School Board / Scholarship pattern: competency-based conceptual MCQs matching student level.',
    },
  },
  {
    match: /cuet|iit jam|nimcet|university|semester/i,
    data: {
      board: 'NTA / Central Universities',
      pyqYearsCovered: [2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Domain Subject Fundamentals', weightScore: 30.0, pyqCount: 45 },
        { topic: 'General Test (Quant & Logical)', weightScore: 22.0, pyqCount: 38 },
        { topic: 'Language Reading Comprehension', weightScore: 18.0, pyqCount: 30 },
        { topic: 'Analytical & Applied Problems', weightScore: 15.0, pyqCount: 25 },
      ],
      hotTopics: ['Domain Fundamentals', 'Quantitative Reasoning', 'Comprehension'],
      trendingTopics: ['Statement-Conclusion', 'Passage-Linked MCQs', 'NCERT + Undergraduate Bridge'],
      alternateTopics: ['Current Affairs & Static GK'],
      examPatternNotes: 'CUET / University Entrance pattern: domain precision + general aptitude speed.',
    },
  },
  {
    match: /\bca\b|icai|\bcs\b|icsi|cseet|\bcma\b|icmai|\bcfa\b|\bfrm\b|acca|commerce|account/i,
    data: {
      board: 'ICAI / ICSI / ICMAI',
      pyqYearsCovered: [2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Accounting Principles & Standards', weightScore: 24.0, pyqCount: 45 },
        { topic: 'Mercantile & Corporate Laws', weightScore: 22.0, pyqCount: 42 },
        { topic: 'Quantitative Finance & Statistics', weightScore: 18.0, pyqCount: 35 },
        { topic: 'Business Economics & Commercial GK', weightScore: 16.0, pyqCount: 32 },
      ],
      hotTopics: ['Accounting Standards', 'Indian Contract & Company Act', 'Time Value of Money', 'Micro & Macro Economics'],
      trendingTopics: ['Case-Scenario Application', 'Audit & Tax Clauses', 'Financial Ratios'],
      alternateTopics: ['Partnership & Company Accounts'],
      examPatternNotes: 'Professional Commerce/Finance pattern: statutory accuracy + practical numerical stems.',
    },
  },
  {
    match: /tet|ctet|net|csir|kvs|nvs|dsssb tgt|dsssb pgt|\bset\b|wbset|mh-set|kset|b\.ed|d\.el\.ed/i,
    data: {
      board: 'NTA / CBSE / State TET',
      pyqYearsCovered: [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Child Development & Pedagogy', weightScore: 24.0, pyqCount: 55 },
        { topic: 'Subject Teaching Methodology', weightScore: 20.0, pyqCount: 46 },
        { topic: 'Research & Teaching Aptitude', weightScore: 18.0, pyqCount: 42 },
        { topic: 'Language & Inclusive Education', weightScore: 16.0, pyqCount: 38 },
      ],
      hotTopics: ['Piaget/Vygotsky Pedagogy', 'NEP 2020 & NCF', 'Classroom Assessment', 'Subject Mastery'],
      trendingTopics: ['Inclusive Classroom Scenarios', 'ICT in Education', 'Higher Education System'],
      alternateTopics: ['Environmental Studies Pedagogy', 'Logical Reasoning'],
      examPatternNotes: 'Teaching/NET pattern: pedagogical application scenarios + factual subject mastery.',
    },
  },
  {
    match: /clat|ailet|lsat|cat|xat|mat|snap|nmat|cmat|mba|judicia|pcs-j|bar council|advocate/i,
    data: {
      board: 'Consortium of NLUs / IIMs / Judiciary',
      pyqYearsCovered: [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Legal / Critical Reasoning', weightScore: 25.0, pyqCount: 50 },
        { topic: 'Reading Comprehension & Verbal', weightScore: 22.0, pyqCount: 46 },
        { topic: 'Quantitative / Data Interpretation', weightScore: 20.0, pyqCount: 42 },
        { topic: 'Constitutional GK & Current Law', weightScore: 18.0, pyqCount: 38 },
      ],
      hotTopics: ['Legal Principles & Torts', 'Assumption/Inference', 'DI Sets & Percentages', 'Supreme Court Landmarks'],
      trendingTopics: ['Passage-Based Critical Reasoning', 'Constitutional Amendments', 'BNS/BNSS/BSA'],
      alternateTopics: ['Vocabulary & Para-Jumbles'],
      examPatternNotes: 'Law/Management/Judiciary pattern: analytical comprehension + precise principle application.',
    },
  },
  {
    match: /ielts|toefl|pte|duolingo|gre|gmat|sat|nid|nift|uceed|ceed|nata/i,
    data: {
      board: 'ETS / GMAC / College Board / Design Councils',
      pyqYearsCovered: [2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Verbal Reasoning & Text Completion', weightScore: 26.0, pyqCount: 42 },
        { topic: 'Quantitative Reasoning & Data', weightScore: 24.0, pyqCount: 40 },
        { topic: 'Academic Reading Comprehension', weightScore: 22.0, pyqCount: 36 },
        { topic: 'Design / Spatial / Visual Aptitude', weightScore: 16.0, pyqCount: 28 },
      ],
      hotTopics: ['Academic Vocabulary in Context', 'Algebra & Data Comparison', 'Inference Passages'],
      trendingTopics: ['Data Sufficiency', 'Visual Spatial Folding/Patterns', 'Evidence-Based Reading'],
      alternateTopics: ['Grammar & Sentence Equivalence'],
      examPatternNotes: 'International/Design Aptitude pattern: high-precision reasoning, vocabulary, and analytical stems.',
    },
  },
  {
    match: /ssc|cgl|chsl|mts|rrb|railway|police|constable|nda|cds|afcat|agniveer|capf|clerkship|patwari|lekhpal|vdo|panchayat|food si|dsssb|gds|stenographer/i,
    data: {
      board: 'SSC / RRB / Defence / State Boards',
      pyqYearsCovered: [2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Quantitative Aptitude (Arithmetic & Mensuration)', weightScore: 22.0, pyqCount: 55 },
        { topic: 'General Intelligence & Reasoning', weightScore: 22.0, pyqCount: 52 },
        { topic: 'General Awareness & Static GK', weightScore: 20.0, pyqCount: 48 },
        { topic: 'English Comprehension & Grammar', weightScore: 18.0, pyqCount: 42 },
      ],
      hotTopics: ['Percentage/Profit-Loss/Time-Work', 'Series & Analogy', 'Polity/History/Science GK', 'Idioms & Error Spotting'],
      trendingTopics: ['Current Affairs (National & Schemes)', 'Trigonometry & Geometry Shortcuts', 'Syllogism & Coding'],
      alternateTopics: ['Blood Relations & Direction', 'One-Word Substitution'],
      examPatternNotes: 'Speed-focused govt exam pattern: crisp single-correct MCQs balancing Quant, Reasoning, GA & English.',
    },
  },
  {
    match: /upsc|cse|ias|ips|wbcs|uppsc|bpsc|mpsc|tnpsc|kpsc|rpsc|opsc|appsc|tspsc|jpsc|cgpsc|hpsc|ppsc|gpsc|kerala psc|mppsc|ukpsc|apsc|state psc/i,
    data: {
      board: 'UPSC / State PSC',
      pyqYearsCovered: [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Indian Polity & Constitution', weightScore: 16.5, pyqCount: 72 },
        { topic: 'Modern Indian History', weightScore: 13.2, pyqCount: 58 },
        { topic: 'Geography (India + World + State)', weightScore: 12.1, pyqCount: 53 },
        { topic: 'Economy & Development', weightScore: 11.4, pyqCount: 50 },
        { topic: 'Environment & Science Tech', weightScore: 9.8, pyqCount: 43 },
      ],
      hotTopics: ['Polity', 'Modern History', 'Geography', 'Economy'],
      trendingTopics: ['Environment', 'Science & Tech in News', 'Governance & Social Justice'],
      alternateTopics: ['Art & Culture', 'State Special GK'],
      examPatternNotes: 'Civil Services Prelims style: analytical elimination, multi-statement, and conceptual clarity MCQs.',
    },
  },
  {
    match: /sbi|ibps|bank|po|clerk|rbi|nabard|sebi|sidbi|lic|gic|niacl|uiic|oicl|nicl|insurance/i,
    data: {
      board: 'IBPS / SBI / RBI / Insurance',
      pyqYearsCovered: [2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
      topicWeightage: [
        { topic: 'Puzzles & Seating Arrangement', weightScore: 15.0, pyqCount: 62 },
        { topic: 'Data Interpretation & Arithmetic', weightScore: 14.3, pyqCount: 55 },
        { topic: 'Simplification & Number Series', weightScore: 11.1, pyqCount: 46 },
        { topic: 'Reading Comprehension & Cloze', weightScore: 10.4, pyqCount: 43 },
        { topic: 'Banking & Financial Awareness', weightScore: 9.2, pyqCount: 38 },
      ],
      hotTopics: ['Puzzles', 'DI', 'Arithmetic', 'Reading Comprehension'],
      trendingTopics: ['RBI Policy & Digital Banking', 'Financial Awareness', 'Inequality & Syllogism'],
      alternateTopics: ['Input-Output', 'Error Spotting'],
      examPatternNotes: 'Banking/Insurance pattern: speed + accuracy puzzles, DI, English & financial awareness.',
    },
  },
];

function pickSeedIntelligence(examName, subject) {
  const cleanName = cleanExamDisplayName(examName);
  const sub = String(subject || '');
  for (const row of SEED_INTELLIGENCE) {
    if (!row.match.test(cleanName) && (!sub || !row.match.test(sub))) continue;
    return row.data;
  }
  const label = cleanName || 'Target Exam';
  return {
    board: label,
    pyqYearsCovered: [2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
    topicWeightage: [
      { topic: `${label} Core Concepts`, weightScore: 30, pyqCount: 0 },
      { topic: 'Applied & Numerical Problems', weightScore: 25, pyqCount: 0 },
      { topic: 'Analytical & Reasoning MCQs', weightScore: 25, pyqCount: 0 },
      { topic: 'Exam-Pattern Revision', weightScore: 20, pyqCount: 0 },
    ],
    hotTopics: [`${label} Core Fundamentals`, 'High-Yield Syllabus Topics'],
    trendingTopics: ['Application & Analytical Stems', 'Trap-Option Elimination'],
    alternateTopics: ['Mixed Revision Coverage'],
    examPatternNotes: `Tailored to ${label} syllabus and real test difficulty — authentic single-correct MCQs.`,
  };
}

/**
 * Weightage + hot/trending/alternate from PYQ lake records.
 * @param {string} examKey
 * @returns {Promise<object|null>}
 */
export async function computeWeightageFromPyqRecords(examKey) {
  const records = await PyqItem.find({ examKey }).lean();
  if (!records.length) return null;

  const byTopic = {};
  const byTopicYear = {};

  for (const r of records) {
    const topic = String(r.topic || r.chapter || 'General').trim();
    byTopic[topic] = (byTopic[topic] || 0) + 1;
    if (!byTopicYear[topic]) byTopicYear[topic] = {};
    byTopicYear[topic][r.year] = (byTopicYear[topic][r.year] || 0) + 1;
  }

  const years = [...new Set(records.map((r) => r.year).filter(Boolean))].sort((a, b) => a - b);
  const total = records.length;
  const yearSpan = years.length || 1;

  const topicWeightage = Object.entries(byTopic)
    .map(([topic, count]) => ({
      topic,
      weightScore: Math.round((count / total) * 1000) / 10,
      pyqCount: count,
    }))
    .sort((a, b) => b.weightScore - a.weightScore)
    .slice(0, 20);

  const hotTopics = topicWeightage
    .filter(({ topic }) => {
      const yMap = byTopicYear[topic] || {};
      const yearsPresent = years.filter((y) => (yMap[y] || 0) > 0).length;
      return yearsPresent / yearSpan >= 0.55;
    })
    .slice(0, 8)
    .map((t) => t.topic);

  const recentYears = years.slice(-3);
  const priorYears = years.slice(-6, -3);
  const trendingTopics = topicWeightage
    .filter(({ topic }) => {
      const yMap = byTopicYear[topic] || {};
      const recent = recentYears.reduce((s, y) => s + (yMap[y] || 0), 0) / Math.max(recentYears.length, 1);
      const prior = priorYears.reduce((s, y) => s + (yMap[y] || 0), 0) / Math.max(priorYears.length, 1);
      return recent > prior * 1.15 && recent >= 1;
    })
    .slice(0, 6)
    .map((t) => t.topic);

  const alternateTopics = topicWeightage
    .filter(({ topic }) => {
      const yMap = byTopicYear[topic] || {};
      const counts = years.map((y) => yMap[y] || 0);
      const nonZero = counts.filter((c) => c > 0).length;
      return nonZero >= 2 && nonZero <= Math.ceil(yearSpan * 0.45);
    })
    .slice(0, 6)
    .map((t) => t.topic);

  return {
    pyqYearsCovered: years,
    topicWeightage,
    hotTopics: hotTopics.length ? hotTopics : topicWeightage.slice(0, 4).map((t) => t.topic),
    trendingTopics: trendingTopics.length ? trendingTopics : topicWeightage.slice(4, 7).map((t) => t.topic),
    alternateTopics: alternateTopics.length ? alternateTopics : topicWeightage.slice(7, 10).map((t) => t.topic),
    source: 'pyq_aggregate',
  };
}

export async function refreshExamIntelligenceRecord(examName, subject, board = '') {
  const examKey = normalizeExamKey(examName, subject);
  const computed = await computeWeightageFromPyqRecords(examKey);
  const seed = pickSeedIntelligence(examName, subject);
  const payload = computed
    ? {
        ...computed,
        board: board || seed.board,
        examPatternNotes: seed.examPatternNotes,
      }
    : {
        ...seed,
        source: 'seed',
      };

  const doc = await ExamPyqIntelligence.findOneAndUpdate(
    { examKey },
    {
      examKey,
      examName: String(examName || '').trim(),
      subject: String(subject || '').trim(),
      board: payload.board || board || seed.board,
      pyqYearsCovered: payload.pyqYearsCovered || [],
      topicWeightage: payload.topicWeightage || [],
      hotTopics: payload.hotTopics || [],
      trendingTopics: payload.trendingTopics || [],
      alternateTopics: payload.alternateTopics || [],
      examPatternNotes: payload.examPatternNotes || '',
      lastComputedAt: new Date(),
      source: payload.source || 'seed',
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();

  return doc;
}

const EXAM_INTEL_MEM_CACHE = new Map();
const EXAM_INTEL_MEM_TTL_MS = 300_000;

export async function getExamIntelligence(examName, subject, targetYear) {
  const examKey = normalizeExamKey(examName, subject);
  const parsedYear = parseInt(String(targetYear), 10) || new Date().getFullYear() + 1;
  const cached = EXAM_INTEL_MEM_CACHE.get(examKey);
  if (cached && (Date.now() - cached.ts) < EXAM_INTEL_MEM_TTL_MS) {
    return { ...cached.data, targetYear: parsedYear };
  }
  const seedFallback = () => ({
    examKey,
    examName: examName || 'General Competitive Exam',
    subject: subject || 'General',
    ...pickSeedIntelligence(examName, subject),
    source: 'seed-fallback',
  });

  let doc = null;
  try {
    doc = await Promise.race([
      ExamPyqIntelligence.findOne({ examKey }).lean(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Exam intelligence DB timeout')), 2500);
      }),
    ]);
  } catch (err) {
    console.warn('[examIntelligence] DB lookup skipped — using seed fallback:', err?.message);
    doc = seedFallback();
  }

  if (!doc) {
    try {
      doc = await Promise.race([
        refreshExamIntelligenceRecord(examName, subject),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('Exam intelligence refresh timeout')), 3000);
        }),
      ]);
    } catch (err) {
      console.warn('[examIntelligence] refresh skipped — using seed fallback:', err?.message);
      doc = seedFallback();
    }
  }

  const normalized = {
    examKey,
    examName: doc.examName || examName,
    subject: doc.subject || subject,
    board: doc.board || '',
    targetYear: parsedYear,
    pyqYearsCovered: doc.pyqYearsCovered || [],
    pyqYearSpan: doc.pyqYearsCovered?.length
      ? `${doc.pyqYearsCovered[0]}–${doc.pyqYearsCovered[doc.pyqYearsCovered.length - 1]}`
      : 'N/A',
    topicWeightage: doc.topicWeightage || [],
    hotTopics: doc.hotTopics || [],
    trendingTopics: doc.trendingTopics || [],
    alternateTopics: doc.alternateTopics || [],
    examPatternNotes: doc.examPatternNotes || '',
    lastComputedAt: doc.lastComputedAt,
    source: doc.source,
  };
  if (EXAM_INTEL_MEM_CACHE.size > 200) EXAM_INTEL_MEM_CACHE.clear();
  EXAM_INTEL_MEM_CACHE.set(examKey, { ts: Date.now(), data: normalized });
  return normalized;
}

const QUESTION_TYPE_LABELS = {
  single: 'Single Correct MCQ',
  multi_statement: 'Multi-Statement (multiple statements I/II/III)',
  assertion_reason: 'Assertion-Reasoning (A/R format)',
  match: 'Match the Following (two-column)',
};

function formatDistribution(dist) {
  const normalized = normalizeDifficultyDistribution(dist);
  const { easy, moderate, hard } = normalized;
  return `Easy ${easy}% · Moderate ${moderate}% · Hard ${hard}% (must match real exam mix)`;
}

export const DEFAULT_DIFFICULTY_DISTRIBUTION = {
  easy: 30,
  moderate: 50,
  hard: 20,
};

function clampDifficultyPercent(value) {
  return Math.max(0, Math.min(100, parseInt(String(value ?? ''), 10) || 0));
}

/** Normalize distribution to sum 100 (server safety net). */
export function normalizeDifficultyDistribution(raw) {
  const easy = clampDifficultyPercent(raw?.easy);
  const moderate = clampDifficultyPercent(raw?.moderate);
  const hard = clampDifficultyPercent(raw?.hard);

  if (easy === 100) return { easy: 100, moderate: 0, hard: 0 };
  if (moderate === 100) return { easy: 0, moderate: 100, hard: 0 };
  if (hard === 100) return { easy: 0, moderate: 0, hard: 100 };

  const sum = easy + moderate + hard;
  if (sum === 100) return { easy, moderate, hard };
  if (sum === 0) return { ...DEFAULT_DIFFICULTY_DISTRIBUTION };

  return {
    easy: Math.round((easy / sum) * 100),
    moderate: Math.round((moderate / sum) * 100),
    hard: Math.max(0, 100 - Math.round((easy / sum) * 100) - Math.round((moderate / sum) * 100)),
  };
}

/**
 * Sharp professor prompt context — user payload + PYQ intelligence block.
 */
export function buildSharpMcqContextText(wizard, intelligence) {
  const exam = cleanExamDisplayName(wizard.targetExam) || 'General Competitive Exam';
  const board = String(wizard.examBoard || intelligence?.board || '').trim() || 'Standard Board';
  const subject = String(wizard.subject || '').trim() || 'General';
  const targetYear = parseInt(String(wizard.targetYear), 10) || new Date().getFullYear() + 1;
  const topics = (wizard.topics || []).map((t) => String(t).trim()).filter(Boolean);
  const weak = (wizard.weakTopics || []).map((t) => String(t).trim()).filter(Boolean);
  const scope = wizard.topicScope === 'full_syllabus' ? 'full syllabus' : 'specific chapters only';
  const count = clampAiMcqQuestionCount(wizard.questionCount);
  const types = (wizard.questionTypes || ['single']).map(
    (t) => QUESTION_TYPE_LABELS[t] || t,
  );
  const dist = normalizeDifficultyDistribution(wizard.difficultyDistribution);

  const intel = intelligence || {};
  const weightLines = (intel.topicWeightage || [])
    .slice(0, 8)
    .map((w) => `- ${w.topic}: ${w.weightScore}% weight (${w.pyqCount || 0} PYQ refs)`)
    .join('\n');

  const pyqBlock = [
    '=== PYQ INTELLIGENCE (server — do NOT ignore) ===',
    `Historical PYQ window: ${intel.pyqYearSpan || 'last 10–15 years'}`,
    intel.hotTopics?.length ? `Hot topics (repeat every year): ${intel.hotTopics.join(', ')}` : '',
    intel.trendingTopics?.length ? `Trending (rising last 3 years): ${intel.trendingTopics.join(', ')}` : '',
    intel.alternateTopics?.length ? `Alternate (every-other-year): ${intel.alternateTopics.join(', ')}` : '',
    weightLines ? `Chapter weightage scores:\n${weightLines}` : '',
    intel.examPatternNotes ? `Exam pattern: ${intel.examPatternNotes}` : '',
  ].filter(Boolean).join('\n');

  const topicBlock =
    wizard.topicScope === 'full_syllabus' || !topics.length
      ? `Topic scope: FULL SYLLABUS for ${subject} — prioritize hot & trending chapters from PYQ block.`
      : `Topic scope: ONLY these chapters/units: ${topics.join(', ')}. Do NOT drift outside this list.`;

  return [
    '=== STUDENT GENERATION REQUEST (sharp context) ===',
    `Target Exam: ${exam}`,
    `Conducting Board / Body: ${board}`,
    `Subject: ${subject}`,
    `Target Exam Year (prediction anchor): ${targetYear}`,
    topicBlock,
    `Difficulty distribution: ${formatDistribution(dist)}`,
    `Question types to include (mix across batch): ${types.join('; ')}`,
    weak.length ? `Weak areas — overweight: ${weak.join(', ')}` : '',
    wizard.preparationPhase === 'revision'
      ? 'Mode: Final revision — multi-concept, exam-trap style.'
      : 'Mode: Foundation — single-concept, theory-first.',
    wizard.includeMistakes
      ? 'Include common wrong-answer trap patterns.'
      : '',
    `Batch size: exactly ${count} unique MCQs.`,
    '',
    pyqBlock,
    '',
    '=== GENERATION RULES ===',
    'CRITICAL: Every question must be UNIQUE (no repeated stems/concepts).',
    'Align difficulty counts to the percentage mix above.',
    'Use PYQ hot/trending topics for at least 60% of questions when scope is full syllabus.',
    buildMcqOutputLanguageRule(wizard.outputLanguage, count),
  ].filter(Boolean).join('\n');
}

/**
 * RAG retrieval — PYQ snippets from data lake for prompt injection.
 */
export async function fetchPyqRagSnippets(examKey, topics = [], limit = 12, meta = {}) {
  const key = String(examKey || '').trim();
  if (!key) return [];

  const topicList = (topics || []).map((t) => String(t).trim()).filter(Boolean);

  try {
    const { semanticSearchPyqSnippets } = await import('./semanticSearchService.js');
    const { snippets, mode } = await semanticSearchPyqSnippets({
      examKey: key,
      examName: meta.examName || '',
      subject: meta.subject || '',
      topics: topicList,
      limit: Math.min(20, Math.max(1, limit)),
    });
    if (snippets?.length) {
      console.log(`[examIntelligence] PYQ RAG mode=${mode} snippets=${snippets.length}`);
      return snippets;
    }
  } catch (err) {
    console.warn('[examIntelligence] semantic RAG fallback:', err?.message);
  }

  const query = { examKey: key };
  if (topicList.length) {
    query.$or = topicList.map((t) => ({
      $or: [
        { topic: { $regex: t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
        { chapter: { $regex: t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
      ],
    }));
  }

  try {
    const rows = await Promise.race([
      PyqItem.find(query)
        .sort({ year: -1 })
        .limit(Math.min(20, Math.max(1, limit)))
        .select('year topic chapter questionText questionType')
        .lean(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('PYQ snippet DB timeout')), 5000);
      }),
    ]);

    return rows
      .filter((r) => r.questionText?.trim())
      .map((r) => {
        const stem = String(r.questionText).trim().slice(0, 280);
        return `[PYQ ${r.year}] ${r.topic || r.chapter || 'General'} (${r.questionType || 'single'}): ${stem}`;
      });
  } catch (err) {
    console.warn('[examIntelligence] PYQ lake lookup skipped:', err?.message);
    return [];
  }
}

/**
 * Dynamic Chief Examiner prompt — NO static template; all variables injected from DB + wizard.
 */
export function buildDynamicExaminerPrompt(wizard, intelligence, ragSnippets = [], generateCount) {
  const exam = cleanExamDisplayName(wizard.targetExam) || 'General Competitive Exam';
  const board = String(wizard.examBoard || intelligence?.board || '').trim() || 'Standard Board';
  const subject = String(wizard.subject || '').trim() || 'General';
  const targetYear = parseInt(String(wizard.targetYear), 10) || new Date().getFullYear() + 1;
  const topics = (wizard.topics || []).map((t) => String(t).trim()).filter(Boolean);
  const types = (wizard.questionTypes || ['single']).map((t) => QUESTION_TYPE_LABELS[t] || t);
  const dist = normalizeDifficultyDistribution(wizard.difficultyDistribution);
  const count = Math.min(200, Math.max(1, parseInt(String(generateCount), 10) || 50));
  const intel = intelligence || {};

  const trendBlock = [
    intel.hotTopics?.length ? `Hot: ${intel.hotTopics.slice(0, 4).join(' | ')}` : '',
    intel.trendingTopics?.length ? `Trending: ${intel.trendingTopics.slice(0, 3).join(' | ')}` : '',
    ...(intel.topicWeightage || []).slice(0, 5).map(
      (w) => `${w.topic} (${w.weightScore}%)`,
    ),
    intel.examPatternNotes ? String(intel.examPatternNotes).slice(0, 120) : '',
  ].filter(Boolean).join('\n');

  const ragBlock = ragSnippets?.length
    ? `\nPYQ style refs (mirror difficulty, do NOT copy):\n${ragSnippets.slice(0, 3).map((s) => String(s).slice(0, 180)).join('\n')}`
    : '';

  const topicConstraint =
    wizard.topicScope === 'full_syllabus' || !topics.length
      ? `Cover full ${subject} syllabus; ≥60% from hot/trending weighted chapters.`
      : `ONLY these chapters/units: ${topics.join(', ')}. Zero drift outside list.`;

  const weak = (wizard.weakTopics || []).filter(Boolean);
  const weakLine = weak.length ? `Overweight weak areas: ${weak.join(', ')}.` : '';

  return `You are a Chief Examiner with 50+ years of ${exam} (${board}) paper-setting experience.

Generate ${count} ${types.join('/')} MCQs for ${subject}, target session ${targetYear}.

Each MCQ must pass this test: "Could this realistically appear in the ${targetYear} ${exam} ${subject} paper?"
If not — do NOT include it. No generic quiz-app questions. No trivial textbook lines.

Trend priority (mirror PYQ weightage — do not invent off-syllabus items):
${trendBlock}${ragBlock}

Constraints:
- ${topicConstraint}
- Difficulty: Easy ${dist.easy}% · Moderate ${dist.moderate}% · Hard ${dist.hard}%
- ${weakLine}
${wizard.includeMistakes ? '- Include plausible distractor traps seen in real papers.' : ''}
- Multi-step / application-based where the real exam uses them; exam-authentic distractors; unique stems.

CRITICAL RULE FOR 'explanation': Do NOT write like an examiner. Act as an empathetic, expert tutor. Break down the 'WHY' step-by-step in a conversational tone. ALWAYS include a brief, intuitive real-world analogy or a simple numerical trick to make the concept click. Keep it concise (max 3-4 sentences) but highly educational.

Output ONLY JSON object (no markdown):
{"questions":[{"question":"...","options":["A","B","C","D"],"correctAnswer":0,"explanation":"...","difficulty":"Easy|Moderate|Hard","topic":"...","questionType":"single"}]}
correctAnswer = 0-based index.
${buildMcqOutputLanguageRule(wizard.outputLanguage, count)}`;
}

/** Recompute all exam keys that have PYQ rows (cron entry). */
export async function recomputeAllPyqIntelligence() {
  const keys = await PyqItem.distinct('examKey');
  let updated = 0;
  for (const examKey of keys) {
    const sample = await PyqItem.findOne({ examKey }).lean();
    if (!sample) continue;
    await refreshExamIntelligenceRecord(sample.examName, sample.subject, sample.board);
    updated += 1;
  }
  return { updated, examKeys: keys.length };
}
