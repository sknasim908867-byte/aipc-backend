/**
 * Tutor semantic cache — Redis key derived from question payload (not unstable questionId).
 * Deduplicates free-chat rows that use synthetic IDs each message while staying cheap (hash only).
 */

import crypto from 'crypto';
import { getRedisClient, REDIS_CONFIG } from '../config/redis.js';

/**
 * @param {string} questionText
 * @param {string} correctOption
 * @param {string} userOption
 * @param {string} [replyLanguage] - MUST be included so Bengali users never get English cached answers
 * @param {Array<{id?:string,text?:string}>} [options] - MCQ options (invalidates cache when bank fixes answers)
 */
export function computeTutorContentFingerprint(
    questionText,
    correctOption,
    userOption,
    replyLanguage = '',
    options = [],
) {
    const optPart = Array.isArray(options) && options.length
        ? options.map((o) => `${String(o.id ?? '')}:${String(o.text ?? '').trim()}`).join('|')
        : '';
    const raw = [
        String(questionText ?? '').trim(),
        String(correctOption ?? '').trim(),
        String(userOption ?? '').trim(),
        String(replyLanguage ?? '').trim().toLowerCase().slice(0, 40),
        optPart,
    ].join('\x1f');
    const normalized = raw.toLowerCase().replace(/\s+/g, ' ').slice(0, 8000);
    return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function tutorSemanticRedisKey(fingerprint) {
    return `${REDIS_CONFIG.KEY_PREFIX}cache:tutor:semantic:v1:${fingerprint}`;
}

function ttlSec() {
    return REDIS_CONFIG.TTL.LONG;
}

export async function getSemanticTutorCached(fingerprint) {
    if (!fingerprint || typeof fingerprint !== 'string') return null;
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return null;
        const raw = await redis.get(tutorSemanticRedisKey(fingerprint));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (
            parsed &&
            typeof parsed.explanationText === 'string' &&
            parsed.explanationText.trim() &&
            typeof parsed.generatedBy === 'string'
        ) {
            return {
                explanationText: parsed.explanationText.trim(),
                generatedBy: parsed.generatedBy.trim(),
            };
        }
        return null;
    } catch {
        return null;
    }
}

export async function setSemanticTutorCached(fingerprint, explanationText, generatedBy) {
    if (!fingerprint || typeof fingerprint !== 'string') return;
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return;
        const payload = JSON.stringify({
            explanationText: String(explanationText || '').trim(),
            generatedBy: String(generatedBy || 'Unknown').trim(),
        });
        await redis.setex(tutorSemanticRedisKey(fingerprint), ttlSec(), payload);
    } catch (e) {
        console.warn('[AITutor] Redis SET semantic tutor skipped:', e.message);
    }
}

export async function delSemanticTutorCached(fingerprint) {
    if (!fingerprint || typeof fingerprint !== 'string') return;
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return;
        await redis.del(tutorSemanticRedisKey(fingerprint));
    } catch (e) {
        console.warn('[AITutor] Redis DEL semantic tutor skipped:', e.message);
    }
}
