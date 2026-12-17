import {
  resolveYoutubeClassPlayback,
  YoutubeStreamExtractionError,
} from '../services/youtubeStreamService.js';

/**
 * @param {unknown} err
 * @returns {{ status: number, message: string, code: string, details: object|null }}
 */
function mapYoutubePlaybackError(err) {
  if (err instanceof YoutubeStreamExtractionError) {
    return {
      status: err.httpStatus,
      message: err.message,
      code: err.code,
      details: err.details,
    };
  }

  const msg = String(err?.message || 'Could not load video stream');
  const statusFromErr = Number(err?.status || err?.response?.status) || 0;

  if (statusFromErr === 403 || statusFromErr === 429) {
    return {
      status: statusFromErr,
      message: msg,
      code: statusFromErr === 429 ? 'RATE_LIMIT' : 'QUOTA_EXCEEDED',
      details: null,
    };
  }

  if (/quota exceeded|rate limit|too many requests/i.test(msg)) {
    return {
      status: 429,
      message: msg,
      code: 'RATE_LIMIT',
      details: null,
    };
  }

  return {
    status: /invalid/i.test(msg) ? 400 : 502,
    message: msg,
    code: 'UNKNOWN',
    details: null,
  };
}

/**
 * When native MP4 extraction fails, return 200 + fallbackMode so the app uses iframe/WebView.
 * @param {import('express').Response} res
 * @param {string} videoId
 * @param {{ message?: string, code?: string }} [meta]
 */
function respondIframeFallback(res, videoId, meta = {}) {
  return res.status(200).json({
    success: true,
    fallbackMode: true,
    videoId,
    playback: null,
    message: meta.message || 'Using in-app YouTube player',
    code: meta.code || 'IFRAME_FALLBACK',
  });
}

/**
 * @param {{ status: number, code: string, message: string }} mapped
 */
function shouldUseIframeFallback(mapped) {
  if (mapped.code === 'INVALID_ID' || mapped.status === 400) return false;
  if (mapped.status === 403 || mapped.status === 429) return true;
  if (
    mapped.code === 'YOUTUBE_BOT_CHECK'
    || mapped.code === 'QUOTA_EXCEEDED'
    || mapped.code === 'RATE_LIMIT'
    || mapped.code === 'NO_STREAM_URL'
  ) {
    return true;
  }
  if (mapped.status >= 500 || mapped.status === 502) return true;
  return true;
}

/**
 * GET /feed/youtube-playback/:videoId
 * Returns a direct MP4 URL for in-app class player, or fallbackMode for iframe playback.
 */
export async function getYoutubeClassPlayback(req, res) {
  const videoId = String(req.params?.videoId || '').trim();

  try {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid YouTube video ID',
        code: 'INVALID_ID',
      });
    }

    const playback = await resolveYoutubeClassPlayback(videoId);
    return res.json({ success: true, fallbackMode: false, playback });
  } catch (err) {
    const mapped = mapYoutubePlaybackError(err);

    if (shouldUseIframeFallback(mapped)) {
      console.warn('[youtube-playback] iframe fallback', {
        videoId,
        code: mapped.code,
        status: mapped.status,
        message: mapped.message,
      });
      return respondIframeFallback(res, videoId, {
        message: mapped.message,
        code: mapped.code,
      });
    }

    console.error('[youtube-playback] request failed', {
      videoId,
      code: mapped.code,
      message: mapped.message,
      status: mapped.status,
    });
    return res.status(mapped.status).json({
      success: false,
      message: mapped.message,
      code: mapped.code,
      details: mapped.details,
    });
  }
}
