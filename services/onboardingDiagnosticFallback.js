/**
 * Curated welcome-test MCQs when AI providers are down or rate-limited.
 * English-only stems — reliable offline fallback for onboarding diagnostic.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { ONBOARDING_DIAGNOSTIC_QUESTION_COUNT } from '../constants/onboardingDiagnostic.js';
import { buildShuffledMcqOptions } from './mcqOptionShuffle.js';

const makeOptId = () => crypto.randomBytes(4).toString('hex');

const FALLBACK_STEMS = [
  {
    text: 'Which article of the Indian Constitution deals with the Right to Equality?',
    options: ['Article 14', 'Article 19', 'Article 21', 'Article 32'],
    correct: 0,
    topic: 'Polity',
    difficulty: 'Easy',
  },
  {
    text: 'The SI unit of electric current is:',
    options: ['Volt', 'Ampere', 'Ohm', 'Watt'],
    correct: 1,
    topic: 'Physics',
    difficulty: 'Easy',
  },
  {
    text: 'Who wrote the national anthem of India, "Jana Gana Mana"?',
    options: ['Bankim Chandra Chattopadhyay', 'Rabindranath Tagore', 'Sarojini Naidu', 'Subhash Chandra Bose'],
    correct: 1,
    topic: 'History',
    difficulty: 'Easy',
  },
  {
    text: 'If 20% of a number is 50, what is the number?',
    options: ['200', '250', '300', '350'],
    correct: 1,
    topic: 'Quantitative Aptitude',
    difficulty: 'Moderate',
  },
  {
    text: 'Which gas is most abundant in the Earth\'s atmosphere?',
    options: ['Oxygen', 'Carbon dioxide', 'Nitrogen', 'Hydrogen'],
    correct: 2,
    topic: 'General Science',
    difficulty: 'Easy',
  },
  {
    text: 'The "Concurrent List" in the Seventh Schedule of the Constitution deals with:',
    options: ['Union subjects only', 'State subjects only', 'Subjects on which both Union and State can legislate', 'Residuary powers'],
    correct: 2,
    topic: 'Polity',
    difficulty: 'Moderate',
  },
  {
    text: 'Choose the correctly spelt word:',
    options: ['Accomodation', 'Accommodation', 'Acommodation', 'Accommadation'],
    correct: 1,
    topic: 'English',
    difficulty: 'Easy',
  },
  {
    text: 'Photosynthesis primarily takes place in which part of the plant?',
    options: ['Root', 'Stem', 'Leaf', 'Flower'],
    correct: 2,
    topic: 'Biology',
    difficulty: 'Easy',
  },
  {
    text: 'Which Indian city is known as the "Silicon Valley of India"?',
    options: ['Hyderabad', 'Pune', 'Bengaluru', 'Chennai'],
    correct: 2,
    topic: 'General Awareness',
    difficulty: 'Easy',
  },
  {
    text: 'A train 120 m long crosses a pole in 6 seconds. Its speed (km/h) is:',
    options: ['60', '72', '80', '90'],
    correct: 1,
    topic: 'Quantitative Aptitude',
    difficulty: 'Moderate',
  },
  {
    text: 'The Panchayat Raj system in India was constitutionalized by which amendment?',
    options: ['42nd', '44th', '73rd', '86th'],
    correct: 2,
    topic: 'Polity',
    difficulty: 'Moderate',
  },
  {
    text: 'Which organ in the human body produces insulin?',
    options: ['Liver', 'Pancreas', 'Kidney', 'Spleen'],
    correct: 1,
    topic: 'Biology',
    difficulty: 'Easy',
  },
  {
    text: 'Find the next term in the series: 2, 6, 12, 20, 30, ?',
    options: ['40', '42', '44', '48'],
    correct: 1,
    topic: 'Reasoning',
    difficulty: 'Moderate',
  },
];

function toMappedQuestion(row) {
  const optionTexts = row.options.map((t) => String(t).trim()).filter(Boolean);
  const correctIdx = Math.min(Math.max(0, row.correct), optionTexts.length - 1);
  return {
    _id: new mongoose.Types.ObjectId(),
    text: row.text,
    type: 'MCQ',
    difficulty: row.difficulty || 'Moderate',
    marks: 4,
    negativeMarks: 1,
    options: buildShuffledMcqOptions(optionTexts, correctIdx, makeOptId),
    solution: { text: '' },
    topic: row.topic || 'General',
    tags: [row.topic || 'General'],
  };
}

/** @returns {import('mongoose').Types.ObjectId[]} mapped questions for welcome test */
export function buildOnboardingFallbackQuestions(_params = {}) {
  return FALLBACK_STEMS.slice(0, ONBOARDING_DIAGNOSTIC_QUESTION_COUNT).map(toMappedQuestion);
}
