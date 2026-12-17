/**
 * Redis-backed seen-question tracking for practice / mock selection.
 * Key: practice:seen:{studentId}:{bankId}
 */
import redis from '../config/redis.js';
import mongoose from 'mongoose';
import PracticeProgress from '../models/StudentProgress.js';
import { shuffleArray } from '../utils/shuffleArray.js';

const KEY_PREFIX = 'practice:seen:';
const SEEN_TTL_SEC = 90 * 24 * 3600;

const seenKey = (studentId, bankId) =>
  `${KEY_PREFIX}${String(studentId)}:${String(bankId)}`;

function isRedisReady() {
  return redis && redis.status === 'ready';
}

export async function getSeenQuestionIds(studentId, bankId) {
  if (!isRedisReady()) return new Set();
  try {
    const members = await redis.smembers(seenKey(studentId, bankId));
    return new Set((members || []).map(String));
  } catch {
    return new Set();
  }
}

export async function markQuestionsSeen(studentId, bankId, questionIds) {
  const ids = (questionIds || []).map(String).filter(Boolean);
  if (!ids.length) return;
  if (isRedisReady()) {
    try {
      const k = seenKey(studentId, bankId);
      await redis.sadd(k, ...ids);
      await redis.expire(k, SEEN_TTL_SEC);
    } catch {
      /* non-fatal */
    }
  }
  await PracticeProgress.markAsSeen(studentId, bankId, ids);
}

export async function clearSeenQuestions(studentId, bankId) {
  if (isRedisReady()) {
    try {
      await redis.del(seenKey(studentId, bankId));
    } catch {
      /* non-fatal */
    }
  }
  await PracticeProgress.resetProgress(studentId, bankId);
}

/**
 * Select unseen questions with Fisher-Yates shuffle.
 * When remaining unseen drops below `requestLimit`, reset the pool (Redis + Mongo).
 */
export async function selectPracticeQuestions(studentId, bankId, allQuestions, requestLimit) {
  const limit = Math.max(1, Number(requestLimit) || 10);
  const pool = Array.isArray(allQuestions)
    ? allQuestions.filter((q) => {
        const id = q?._id;
        return id && mongoose.isValidObjectId(String(id));
      })
    : [];
  if (!pool.length) {
    return { selected: [], remaining: 0, mode: 'exhausted', poolReset: false };
  }

  let unseen = await PracticeProgress.filterUnseen(studentId, bankId, pool);
  const redisSeen = await getSeenQuestionIds(studentId, bankId);
  if (redisSeen.size > 0) {
    unseen = unseen.filter((q) => !redisSeen.has(String(q._id)));
  }

  let poolReset = false;
  if (unseen.length > 0 && unseen.length < limit) {
    await clearSeenQuestions(studentId, bankId);
    unseen = [...pool];
    poolReset = true;
  }

  if (!unseen.length) {
    return { selected: [], remaining: 0, mode: 'exhausted', poolReset };
  }

  const safeLimit = Math.min(limit, unseen.length);
  const selected = shuffleArray(unseen).slice(0, safeLimit);
  const ids = selected.map((q) => String(q._id));
  await markQuestionsSeen(studentId, bankId, ids);

  return {
    selected,
    remaining: Math.max(0, unseen.length - selected.length),
    mode: poolReset ? 'pool_reset' : 'fresh',
    poolReset,
  };
}
