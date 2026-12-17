/**
 * Post-deploy KBC smoke test — json_object envelope parse + 3-question generation.
 */
import dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';
import { parseKbcJsonArray, runKbcAiExaminerWaterfall } from '../services/kbcAiExaminerWaterfall.js';

const wrapped = JSON.stringify({
    questions: [
        {
            question: 'Q1',
            options: ['A', 'B', 'C', 'D'],
            correctAnswer: 0,
            explanation: 'PYQ 2020',
        },
    ],
});
const envelope = parseKbcJsonArray(wrapped);
if (!envelope?.length) {
    console.error('FAIL: parseKbcJsonArray json_object envelope');
    process.exit(1);
}
console.log('parseKbcJsonArray envelope: OK');

const uri = process.env.MONGO_URI?.trim();
if (!uri) {
    console.error('FAIL: MONGO_URI not set');
    process.exit(1);
}
await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });

const t0 = Date.now();
const raw = await runKbcAiExaminerWaterfall({
    syllabusText: 'SSC CGL General Awareness',
    count: 3,
    bankTitle: 'Deploy test',
});
const arr = parseKbcJsonArray(raw);
const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`KBC generate: ${arr?.length || 0} MCQs in ${sec}s`);
if ((arr?.length || 0) < 2) {
    console.error('FAIL: KBC generation returned too few MCQs');
    process.exit(1);
}

console.log('PASS: KBC deploy test OK');
await mongoose.disconnect().catch(() => {});
process.exit(0);
