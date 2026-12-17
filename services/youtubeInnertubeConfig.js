/**
 * InnerTube session config — dynamic (Redis/Mongo) with .env fallback.
 * Used by youtubeStreamService.js — keeps Promise.any() race logic unchanged.
 */
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { getYoutubeExtractionConfig } from './systemYoutubeConfig.js';

/** @type {import('undici').ProxyAgent|null} */
let proxyAgent = null;
/** @type {string|null} */
let proxyAgentUrl = null;
/** @type {import('youtubei.js').Types.FetchFunction|null} */
let proxiedFetch = null;

/**
 * @typedef {{ poToken?: string, visitorData?: string, proxyUrl?: string, sources?: object }} YoutubeInnertubeConfig
 */

/**
 * Load effective config (memory → Redis → Mongo → env).
 * @returns {Promise<YoutubeInnertubeConfig & { environment?: string }>}
 */
export async function resolveYoutubeInnertubeConfig() {
  return getYoutubeExtractionConfig();
}

/** Safe config snapshot for logs (never prints secrets). */
export function snapshotYoutubeInnertubeConfig(config) {
  const poToken = config?.poToken;
  const visitorData = config?.visitorData;
  const proxyUrl = config?.proxyUrl;
  let proxyHost = null;
  if (proxyUrl) {
    try {
      proxyHost = new URL(proxyUrl).host;
    } catch {
      proxyHost = '(invalid-url)';
    }
  }
  return {
    poTokenConfigured: Boolean(poToken),
    visitorDataConfigured: Boolean(visitorData),
    proxyConfigured: Boolean(proxyUrl),
    proxyHost,
    generateSessionLocally: Boolean(visitorData),
    sources: config?.sources || null,
  };
}

/**
 * @param {YoutubeInnertubeConfig} config
 * @returns {import('youtubei.js').Types.FetchFunction|undefined}
 */
export function getInnertubeFetch(config) {
  const proxyUrl = config?.proxyUrl?.trim();
  if (!proxyUrl) return undefined;

  if (proxiedFetch && proxyAgentUrl === proxyUrl) {
    return proxiedFetch;
  }

  proxyAgent = new ProxyAgent(proxyUrl);
  proxyAgentUrl = proxyUrl;

  proxiedFetch = (input, init = {}) => {
    const requestInit = { ...init, dispatcher: init.dispatcher ?? proxyAgent };
    return undiciFetch(input, requestInit);
  };

  return proxiedFetch;
}

/** Drop proxied fetch when admin changes proxy URL. */
export function resetInnertubeFetchCache() {
  proxyAgent = null;
  proxyAgentUrl = null;
  proxiedFetch = null;
}

/**
 * @param {import('youtubei.js').ClientType} clientType
 * @param {YoutubeInnertubeConfig} config
 */
export function buildInnertubeCreateOptions(clientType, config) {
  const poToken = config?.poToken?.trim();
  const visitorData = config?.visitorData?.trim();
  const fetchFn = getInnertubeFetch(config);

  /** @type {Record<string, unknown>} */
  const options = {
    client_type: clientType,
  };

  if (poToken) {
    options.po_token = poToken;
  }

  if (visitorData) {
    options.visitor_data = visitorData;
    options.generate_session_locally = true;
  }

  if (fetchFn) {
    options.fetch = fetchFn;
  }

  return options;
}

/**
 * @param {import('youtubei.js').ClientType} clientType
 * @param {YoutubeInnertubeConfig} config
 */
export function innertubeClientCacheKey(clientType, config) {
  const poToken = config?.poToken?.trim();
  const visitorData = config?.visitorData?.trim();
  const proxyUrl = config?.proxyUrl?.trim();
  let proxyTag = 'direct';
  if (proxyUrl) {
    try {
      proxyTag = new URL(proxyUrl).host;
    } catch {
      proxyTag = 'proxy-invalid';
    }
  }
  const poTag = poToken ? `po${poToken.length}` : 'nopo';
  const vdTag = visitorData ? `vd${visitorData.length}` : 'novd';
  return `${String(clientType)}|${proxyTag}|${poTag}|${vdTag}`;
}
