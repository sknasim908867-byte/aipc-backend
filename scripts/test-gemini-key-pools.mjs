/**
 * Verify paid/image Gemini keys are excluded from text pools.
 */
import {
    collectEnvKeys,
    collectTextGeminiKeys,
    getGeminiImageOnlyKeys,
} from '../services/ApiKeyRotator.js';
import { getGeminiImageKey } from '../services/pushAiUsageTracker.js';

const imageKeys = getGeminiImageOnlyKeys();
const textKeys = collectTextGeminiKeys();
const overlap = textKeys.filter((k) => imageKeys.includes(k));

console.log('Image-only keys configured:', imageKeys.length);
console.log('Text Gemini keys:', textKeys.length);
console.log('Overlap (must be 0):', overlap.length);

if (overlap.length > 0) {
    console.error('FAIL — paid/image key found in text pool');
    process.exit(1);
}

const imageKey = getGeminiImageKey();
if (imageKey && !imageKeys.includes(imageKey)) {
    console.error('FAIL — getGeminiImageKey not in image pool');
    process.exit(1);
}

console.log('PASS — Gemini paid/image key isolated from text waterfalls');
console.log('Raw GEMINI_KEY pool size:', collectEnvKeys('GEMINI_KEY').length);
