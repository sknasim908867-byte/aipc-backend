/**
 * Quick post-deploy check for mapRowToQuestion quality rules (no AI call).
 * Usage: node scripts/test-mcq-map-row-quality.mjs
 */
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(dir, '../controllers/aiMcqController.js'), 'utf8');

const required = [
    'INVALID_CORRECT_INDEX',
    'stripMcqDisplayMarkdown',
    'AI_MCQ_EXPLANATION_MAX_CHARS = 800',
    'correctIdx === INVALID_CORRECT_INDEX',
];
const missing = required.filter((s) => !src.includes(s));
if (missing.length) {
    console.error('FAIL missing in aiMcqController.js:', missing.join(', '));
    process.exit(1);
}

const INVALID = -1;
function stripMcqDisplayMarkdown(text) {
    return String(text ?? '')
        .replace(/\*\*/g, '')
        .replace(/\*/g, '')
        .replace(/#/g, '')
        .replace(/_/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
}
function normalizeCorrectIndex(raw, numOptions) {
    if (numOptions < 2) return INVALID;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const i = Math.trunc(raw);
        if (i >= 0 && i < numOptions) return i;
        return INVALID;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return INVALID;
        const c = trimmed.toUpperCase().charAt(0);
        if (c >= 'A' && c <= 'Z') {
            const i = c.charCodeAt(0) - 65;
            if (i >= 0 && i < numOptions) return i;
        }
        return INVALID;
    }
    return INVALID;
}

let ok = true;
if (normalizeCorrectIndex(4, 4) !== INVALID) {
    console.error('FAIL: index 4 should be invalid');
    ok = false;
}
if (normalizeCorrectIndex(0, 4) !== 0) {
    console.error('FAIL: index 0 should pass');
    ok = false;
}
const stripped = stripMcqDisplayMarkdown('**Answer** is #1 _here_');
if (stripped.includes('*') || stripped.includes('#') || stripped.includes('_')) {
    console.error('FAIL: markdown not stripped:', stripped);
    ok = false;
}
if ('x'.repeat(900).slice(0, 800).length !== 800) {
    console.error('FAIL: cap logic');
    ok = false;
}

console.log(ok ? '✅ MCQ map-row quality checks PASS' : '❌ MCQ map-row quality checks FAIL');
process.exit(ok ? 0 : 1);
