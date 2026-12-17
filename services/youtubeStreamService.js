/**
 * Resolve YouTube video IDs to direct MP4/HLS streams (no iframe / no in-player ads).
 *
 * LIBRARY MAINTENANCE — YouTube changes bot checks frequently. Keep `youtubei.js`
 * on the latest release and configure YOUTUBE_PO_TOKEN + YOUTUBE_VISITOR_DATA
 * (node scripts/generate-youtube-token.js). On Oracle VPS, also set YOUTUBE_PROXY_URL.
 */
import { LRUCache } from 'lru-cache';
import { ClientType, Innertube } from 'youtubei.js';
import {
  buildInnertubeCreateOptions,
  innertubeClientCacheKey,
  resetInnertubeFetchCache,
  resolveYoutubeInnertubeConfig,
  snapshotYoutubeInnertubeConfig,
} from './youtubeInnertubeConfig.js';

const CACHE_TTL_MS = 45 * 60 * 1000;
const CACHE_MAX = 400;

const playbackCache = new LRUCache({
  max: CACHE_MAX,
  ttl: CACHE_TTL_MS,
});

/** Short-circuit repeated bot-check failures (datacenter IP). */
const botBlockCache = new LRUCache({
  max: 1,
  ttl: 15 * 60 * 1000,
});

/** Per-video failed extraction — instant iframe fallback on repeat requests. */
const failedPlaybackCache = new LRUCache({
  max: 600,
  ttl: 20 * 60 * 1000,
});

/** Hard cap per InnerTube client attempt (create + getBasicInfo). */
const CLIENT_TIMEOUT_MS = 3_500;
/** Wall-clock cap for the entire Promise.any race (all clients). */
const EXTRACTION_RACE_CAP_MS = 4_500;

/**
 * Top 3 clients — raced with Promise.any(); first success wins (~sub-second when cached).
 * Order reflects typical success on mobile-style playback without cipher decode.
 */
const INNERTUBE_CLIENT_PRIMARY = [
  ClientType.ANDROID,
  ClientType.IOS,
  ClientType.TV_EMBEDDED,
];

/** Reused across requests to avoid repeated Innertube.create() cold starts. */
const innertubeByClient = new Map();
const innertubeInflight = new Map();
const warmInflight = new Map();

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label || 'operation'} timed out after ${ms}ms`));
    }, ms);
    Promise.resolve(promise)
      .then((v) => {
        clearTimeout(timer);
        resolve(v);
      })
      .catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
  });
}

function remainingMs(deadline) {
  return Math.max(400, deadline - Date.now());
}

async function getInnertube(clientType, innertubeConfig, deadline) {
  const key = innertubeClientCacheKey(clientType, innertubeConfig);
  const cached = innertubeByClient.get(key);
  if (cached) return cached;

  const clientLabel = String(clientType);
  const remaining = remainingMs(deadline);

  const inflight = innertubeInflight.get(key);
  if (inflight) {
    return withTimeout(inflight, remaining, `innertube-wait:${clientLabel}`);
  }

  const createOptions = buildInnertubeCreateOptions(clientType, innertubeConfig);
  const task = withTimeout(
    Innertube.create(createOptions),
    remaining,
    `innertube-create:${clientLabel}`,
  )
    .then((yt) => {
      innertubeByClient.set(key, yt);
      return yt;
    })
    .catch((err) => {
      innertubeByClient.delete(key);
      throw err;
    })
    .finally(() => {
      innertubeInflight.delete(key);
    });

  innertubeInflight.set(key, task);
  return task;
}

/** Call after admin updates YouTube tokens (drops stale Innertube sessions). */
export function clearInnertubeClientCache() {
  innertubeByClient.clear();
  innertubeInflight.clear();
  resetInnertubeFetchCache();
}

/** Thrown by tryExtractWithClient so Promise.any skips failed attempts. */
class ClientExtractAttemptError extends Error {
  /** @param {object} fail */
  constructor(fail) {
    super(fail.message || fail.reason || 'InnerTube client failed');
    this.name = 'ClientExtractAttemptError';
    this.fail = fail;
  }
}

/** Structured extraction failure for API + logs. */
export class YoutubeStreamExtractionError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, httpStatus?: number, details?: object }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'YoutubeStreamExtractionError';
    this.code = options.code || 'EXTRACTION_FAILED';
    this.httpStatus = options.httpStatus ?? 502;
    this.details = options.details ?? null;
  }
}

function textFromYoutubeNode(node) {
  if (!node) return null;
  if (typeof node === 'string') return node;
  if (typeof node.toString === 'function') {
    const s = String(node.toString());
    if (s && s !== '[object Object]') return s;
  }
  if (typeof node.text === 'string') return node.text;
  if (node.text?.text) return textFromYoutubeNode(node.text);
  return null;
}

/** Safe snapshot of InnerTube playability for logs/API. */
export function snapshotPlayability(playability) {
  if (!playability) return null;
  return {
    status: playability.status ?? null,
    reason: playability.reason ?? null,
    embeddable: playability.embeddable ?? null,
    login_required: playability.login_required ?? null,
    age_restricted: playability.age_restricted ?? null,
    error_screen_type: playability.error_screen?.type ?? null,
    error_screen_reason: textFromYoutubeNode(playability.error_screen?.reason),
    error_screen_subreason: textFromYoutubeNode(playability.error_screen?.subreason),
  };
}

/** Summarize streaming_data without logging full signed URLs. */
export function summarizeStreamingData(streaming) {
  if (!streaming) {
    return { present: false };
  }
  const formats = streaming.formats || [];
  const adaptive = streaming.adaptive_formats || [];
  const summarize = (list) => ({
    count: list.length,
    withDirectUrl: list.filter((f) => Boolean(f?.url)).length,
    withCipher: list.filter((f) => Boolean(f?.signature_cipher || f?.cipher)).length,
    heights: list
      .map((f) => Number(f?.height) || 0)
      .filter((h) => h > 0)
      .slice(0, 8),
  });
  return {
    present: true,
    progressive: summarize(formats),
    adaptive: summarize(adaptive),
  };
}

function snapshotFormat(format) {
  if (!format) return null;
  return {
    itag: format.itag ?? null,
    quality_label: format.quality_label ?? format.quality ?? null,
    has_video: format.has_video ?? null,
    has_audio: format.has_audio ?? null,
    has_url: Boolean(format.url),
    has_cipher: Boolean(format.signature_cipher || format.cipher),
    height: format.height ?? null,
  };
}

function pickProgressiveFormat(info) {
  const streaming = info?.streaming_data;
  if (!streaming) return null;

  const candidates = (streaming.formats || []).filter(
    (f) => f.has_video && f.has_audio && f.url,
  );
  if (candidates.length === 0) {
    return info.chooseFormat({ type: 'video+audio', quality: 'best' });
  }

  candidates.sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0));
  return candidates[0];
}

/** Progressive MP4 first; fall back to YouTube HLS manifest (ExoPlayer / AVPlayer). */
function pickStreamTarget(info) {
  const format = pickProgressiveFormat(info);
  if (format?.url) {
    return {
      url: format.url,
      qualityLabel: String(format.quality_label || format.quality || 'auto'),
      streamKind: 'progressive',
      format,
    };
  }

  const hlsUrl = info?.streaming_data?.hls_manifest_url;
  if (typeof hlsUrl === 'string' && hlsUrl.trim()) {
    return {
      url: hlsUrl.trim(),
      qualityLabel: 'HLS',
      streamKind: 'hls',
      format: null,
    };
  }

  return null;
}

function failuresFromAggregate(err) {
  if (err && typeof err === 'object' && Array.isArray(err.errors)) {
    return err.errors.map((e) => e?.fail || { stage: 'exception', message: e?.message });
  }
  return [{ stage: 'exception', message: err?.message || 'Unknown extraction error' }];
}

/**
 * @param {import('youtubei.js').ClientType} clientType
 * @param {string} videoId
 * @param {Awaited<ReturnType<typeof resolveYoutubeInnertubeConfig>>} innertubeConfig
 * @returns {Promise<{ info: object, format: object|null, client: string, stream: object }>}
 */
async function tryExtractWithClient(clientType, videoId, innertubeConfig) {
  const clientLabel = String(clientType);
  const startedAt = Date.now();
  const deadline = startedAt + CLIENT_TIMEOUT_MS;

  try {
    const yt = await getInnertube(clientType, innertubeConfig, deadline);
    const info = await withTimeout(
      yt.getBasicInfo(videoId),
      remainingMs(deadline),
      `innertube:${clientLabel}`,
    );
    const playability = info?.playability_status;
    const playabilityStatus = playability?.status;

    if (playabilityStatus && playabilityStatus !== 'OK') {
      throw new ClientExtractAttemptError({
        client: clientLabel,
        stage: 'playability',
        status: playabilityStatus,
        reason: playability?.reason || snapshotPlayability(playability)?.error_screen_reason,
        elapsedMs: Date.now() - startedAt,
      });
    }

    const format = pickProgressiveFormat(info);
    const stream = pickStreamTarget(info);
    if (stream?.url) {
      return {
        info,
        format: stream.format || format,
        client: clientLabel,
        stream,
        elapsedMs: Date.now() - startedAt,
      };
    }

    throw new ClientExtractAttemptError({
      client: clientLabel,
      stage: 'no_stream_url',
      streaming: summarizeStreamingData(info?.streaming_data),
      format: snapshotFormat(format),
      elapsedMs: Date.now() - startedAt,
    });
  } catch (err) {
    if (err instanceof ClientExtractAttemptError) throw err;
    const info = err?.info ?? null;
    throw new ClientExtractAttemptError({
      client: clientLabel,
      stage: 'exception',
      message: err?.message,
      playability: info?.status
        ? { status: info.status, reason: info.reason }
        : null,
      elapsedMs: Date.now() - startedAt,
    });
  }
}

/**
 * Race primary InnerTube clients — first valid stream wins (fail-fast ~3.5s max).
 * @param {string} videoId
 * @returns {Promise<{ info: object, format: object|null, client: string, stream: object }>}
 */
async function extractWithClientFallback(videoId) {
  if (botBlockCache.get('blocked')) {
    throw new YoutubeStreamExtractionError(
      'YouTube blocked extraction (bot check / login required on all clients)',
      {
        code: 'YOUTUBE_BOT_CHECK',
        httpStatus: 403,
        details: { videoId, cached: true },
      },
    );
  }

  const raceStarted = Date.now();
  let attempts = [];
  const innertubeConfig = await resolveYoutubeInnertubeConfig();

  try {
    const winner = await Promise.race([
      Promise.any(
        INNERTUBE_CLIENT_PRIMARY.map((ct) => tryExtractWithClient(ct, videoId, innertubeConfig)),
      ),
      new Promise((_, reject) => {
        setTimeout(
          () => reject(new Error(`extraction race cap after ${EXTRACTION_RACE_CAP_MS}ms`)),
          EXTRACTION_RACE_CAP_MS,
        );
      }),
    ]);
    const innertubeSnapshot = snapshotYoutubeInnertubeConfig(innertubeConfig);
    console.info('[youtube-stream] extraction ok', {
      videoId,
      client: winner.client,
      streamKind: winner.stream?.streamKind,
      elapsedMs: Date.now() - raceStarted,
      clientElapsedMs: winner.elapsedMs,
      innertube: innertubeSnapshot,
    });
    return winner;
  } catch (err) {
    attempts = failuresFromAggregate(err);
  }

  const innertubeSnapshot = snapshotYoutubeInnertubeConfig(innertubeConfig);
  console.error('[youtube-stream] all primary InnerTube clients failed', {
    videoId,
    elapsedMs: Date.now() - raceStarted,
    attempts,
    innertube: innertubeSnapshot,
  });

  const loginRequired = attempts.some((a) => a.status === 'LOGIN_REQUIRED');
  if (loginRequired) {
    botBlockCache.set('blocked', true);
  }

  throw new YoutubeStreamExtractionError(
    loginRequired
      ? 'YouTube blocked extraction (bot check / login required on all clients)'
      : 'No playable stream for this video (all InnerTube clients failed)',
    {
      code: loginRequired ? 'YOUTUBE_BOT_CHECK' : 'NO_STREAM_URL',
      httpStatus: loginRequired ? 403 : 502,
      details: { videoId, attempts, elapsedMs: Date.now() - raceStarted },
    },
  );
}

/**
 * Fire-and-forget: populate playbackCache before the user taps Play.
 * Call when a YouTube post enters the viewport (feed FlashList onViewableItemsChanged).
 * @param {string} videoId
 * @returns {Promise<void>}
 */
export function warmYoutubeClassPlayback(videoId) {
  const id = String(videoId || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return Promise.resolve();
  if (playbackCache.get(id)) return Promise.resolve();
  if (warmInflight.has(id)) return warmInflight.get(id);

  const task = resolveYoutubeClassPlayback(id)
    .catch(() => {})
    .finally(() => {
      warmInflight.delete(id);
    });

  warmInflight.set(id, task);
  return task;
}

/**
 * @param {string} videoId
 * @returns {Promise<{ videoId: string, streamUrl: string, title: string, durationSeconds: number, qualityLabel: string, thumbnailUrl: string|null }>}
 */
export async function resolveYoutubeClassPlayback(videoId) {
  const id = String(videoId || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
    throw new YoutubeStreamExtractionError('Invalid YouTube video ID', {
      code: 'INVALID_ID',
      httpStatus: 400,
      details: { videoId: id },
    });
  }

  const cached = playbackCache.get(id);
  if (cached) return cached;

  if (failedPlaybackCache.has(id)) {
    throw new YoutubeStreamExtractionError(
      'No playable stream for this video (cached failure)',
      {
        code: failedPlaybackCache.get(id) || 'NO_STREAM_URL',
        httpStatus: 502,
        details: { videoId: id, cached: true },
      },
    );
  }

  const started = Date.now();
  let info;
  let stream;
  let client;
  try {
    ({ info, stream, client } = await extractWithClientFallback(id));
  } catch (err) {
    const code = err instanceof YoutubeStreamExtractionError
      ? err.code
      : 'EXTRACTION_FAILED';
    failedPlaybackCache.set(id, code);
    throw err;
  }
  const streamUrl = stream.url;

  const basic = info.basic_info || {};
  const payload = {
    videoId: id,
    streamUrl,
    streamKind: stream.streamKind || 'progressive',
    title: String(basic.title || 'Class video').slice(0, 200),
    durationSeconds: Math.max(0, Number(basic.duration) || 0),
    qualityLabel: String(stream.qualityLabel || 'auto'),
    thumbnailUrl: basic.thumbnail?.[0]?.url || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    innertubeClient: client,
  };

  playbackCache.set(id, payload);
  console.info('[youtube-stream] playback resolved', {
    videoId: id,
    client,
    streamKind: payload.streamKind,
    cacheHit: false,
    totalMs: Date.now() - started,
  });
  return payload;
}
