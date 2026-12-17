/**
 * ======================================================================================
 * 📱 DEVICE PARSER — India IT Act 2000 §43A Compliant Data Collection
 * ======================================================================================
 * Parses User-Agent and combines with frontend-sent device data + IP geolocation.
 * All data collected with user consent per AIPC Privacy Policy.
 * ======================================================================================
 */

// Lazy-load geoip-lite: the full IP DB (~60MB) is only pulled into RAM on the
// first actual geo lookup, not at server startup. This saves ~60MB at boot.
import { createRequire } from 'module';
const _cjsRequire = createRequire(import.meta.url);
let _geoip = null;
function _getGeoip() {
    if (!_geoip) {
        try { _geoip = _cjsRequire('geoip-lite'); } catch { _geoip = { lookup: () => null }; }
    }
    return _geoip;
}

/** Allowed keys from mobile/web clients before merge with IP + User-Agent. */
const FINGERPRINT_CLIENT_KEYS = [
    'deviceType', 'os', 'osVersion', 'browser', 'browserVersion',
    'screenResolution', 'model', 'brand', 'appVersion',
    'networkType', 'effectiveType', 'isp', 'carrier',
    'gpsLat', 'gpsLng', 'city', 'country',
    'address', 'placeName', 'region', 'district', 'postalCode',
];

function sanitizeFingerprintPayload(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const key of FINGERPRINT_CLIENT_KEYS) {
        if (raw[key] === undefined || raw[key] === null) continue;
        if (key === 'deviceType') {
            const v = String(raw[key]).trim().toLowerCase();
            if (['mobile', 'tablet', 'desktop', 'tv', 'unknown'].includes(v)) out[key] = v;
            continue;
        }
        if (key === 'gpsLat' || key === 'gpsLng') {
            const n = Number(raw[key]);
            if (Number.isFinite(n)) out[key] = n;
            continue;
        }
        if (typeof raw[key] === 'string') {
            const t = raw[key].trim();
            if (!t) continue;
            const max =
                key === 'model' ? 100
                : key === 'brand' ? 60
                : key === 'country' ? 60
                : key === 'screenResolution' ? 20
                : 80;
            out[key] = t.slice(0, max);
            continue;
        }
        out[key] = raw[key];
    }
    return out;
}

// ─── UA Pattern Matchers ─────────────────────────────────────────────────────

const UA_PATTERNS = {
    // Device Type
    tv: /SmartTV|SMART-TV|HbbTV|NetCast|DLNA|GoogleTV|AppleTV|boxee|Kylo|Roku|DTV|AndroidTV|AFTB|AFTT|AFTS|Fire TV/i,
    tablet: /iPad|Android(?!.*Mobile)|Tablet|PlayBook|Silk/i,
    /** RN / native stacks often omit "Mobile" in UA; okhttp / WebView markers are common on Android. */
    mobile: /Mobile|iPhone|iPod|BlackBerry|IEMobile|Opera Mini|Android.*Mobile|webOS|; wv\)|okhttp|ReactNative/i,

    // Operating System
    android: /Android\s([\d.]+)/i,
    ios: /iPhone OS\s([\d_]+)|iPad;\s*CPU\s*OS\s*([\d_]+)/i,
    windows: /Windows NT\s([\d.]+)/i,
    mac: /Mac OS X\s([\d_.]+)/i,
    linux: /Linux/i,

    // Browser
    chrome: /Chrome\/([\d.]+)/i,
    firefox: /Firefox\/([\d.]+)/i,
    safari: /Version\/([\d.]+).*Safari/i,
    edge: /Edg\/([\d.]+)/i,
    samsung: /SamsungBrowser\/([\d.]+)/i,
    ucbrowser: /UCBrowser\/([\d.]+)/i,
    opera: /OPR\/([\d.]+)|Opera\/([\d.]+)/i,

    // Device Model (Android)
    androidModel: /;\s*([^;)]+?)\s*(Build|MIUI|EMUI)/i,
};

/**
 * Parse User-Agent string into structured device info.
 */
export function parseUserAgent(ua = '') {
    if (!ua) return { deviceType: 'unknown', os: '', osVersion: '', browser: '', browserVersion: '', model: '' };

    let deviceType = 'desktop';
    if (UA_PATTERNS.tv.test(ua)) deviceType = 'tv';
    // Phones without "Mobile" in UA can match tablet regex — classify phones/webviews before tablet.
    else if (UA_PATTERNS.mobile.test(ua)) deviceType = 'mobile';
    else if (UA_PATTERNS.tablet.test(ua)) deviceType = 'tablet';

    let os = '', osVersion = '';
    const androidMatch = ua.match(UA_PATTERNS.android);
    const iosMatch     = ua.match(UA_PATTERNS.ios);
    const winMatch     = ua.match(UA_PATTERNS.windows);
    const macMatch     = ua.match(UA_PATTERNS.mac);

    if (androidMatch) { os = 'Android'; osVersion = androidMatch[1]; }
    else if (iosMatch) { os = 'iOS'; osVersion = (iosMatch[1] || iosMatch[2] || '').replace(/_/g, '.'); }
    else if (winMatch) { os = 'Windows'; osVersion = winMatch[1]; }
    else if (macMatch) { os = 'macOS'; osVersion = macMatch[1].replace(/_/g, '.'); }
    else if (UA_PATTERNS.linux.test(ua)) { os = 'Linux'; }

    let browser = '', browserVersion = '';
    const edgeMatch    = ua.match(UA_PATTERNS.edge);
    const samsungMatch = ua.match(UA_PATTERNS.samsung);
    const ucMatch      = ua.match(UA_PATTERNS.ucbrowser);
    const operaMatch   = ua.match(UA_PATTERNS.opera);
    const chromeMatch  = ua.match(UA_PATTERNS.chrome);
    const safariMatch  = ua.match(UA_PATTERNS.safari);
    const ffMatch      = ua.match(UA_PATTERNS.firefox);

    if (edgeMatch)    { browser = 'Edge';          browserVersion = edgeMatch[1]; }
    else if (samsungMatch) { browser = 'Samsung';  browserVersion = samsungMatch[1]; }
    else if (ucMatch)     { browser = 'UC Browser'; browserVersion = ucMatch[1]; }
    else if (operaMatch)  { browser = 'Opera';     browserVersion = operaMatch[1] || operaMatch[2]; }
    else if (chromeMatch) { browser = 'Chrome';    browserVersion = chromeMatch[1]; }
    else if (safariMatch) { browser = 'Safari';    browserVersion = safariMatch[1]; }
    else if (ffMatch)     { browser = 'Firefox';   browserVersion = ffMatch[1]; }

    // Android device model
    let model = '';
    if (os === 'Android') {
        const modelMatch = ua.match(UA_PATTERNS.androidModel);
        if (modelMatch) model = modelMatch[1].trim().substring(0, 80);
    }

    const uaLooksNativeHttp = /okhttp|ReactNative/i.test(ua);
    if (deviceType === 'desktop' && uaLooksNativeHttp) {
        deviceType = 'mobile';
    }

    return {
        deviceType,
        os: os.substring(0, 50),
        osVersion: osVersion.substring(0, 30),
        browser: browser.substring(0, 50),
        browserVersion: browserVersion.substring(0, 20),
        model: model.substring(0, 100),
    };
}

/**
 * Resolve IP → geo location + ISP using geoip-lite.
 * geoip-lite does NOT include ISP data (that requires MaxMind GeoIP2 paid DB).
 * We return city/country and mark ISP as "unavailable" unless frontend sends it.
 */
export function resolveGeo(ip) {
    if (!ip || ip === '::1' || ip === '127.0.0.1') {
        return { city: 'localhost', country: 'IN', isp: '' };
    }

    try {
        // Strip IPv6 prefix
        const cleanIp = ip.replace(/^::ffff:/, '');
        const geo = _getGeoip().lookup(cleanIp);
        if (!geo) return { city: '', country: '', isp: '' };
        return {
            city: geo.city || '',
            country: geo.country || '',
            isp: '', // ISP requires paid MaxMind DB; frontend can pass carrier from navigator.connection
        };
    } catch {
        return { city: '', country: '', isp: '' };
    }
}

/**
 * Build full device fingerprint from request + optional frontend payload.
 * 
 * @param {object} req        — Express request
 * @param {object} clientData — Body field `deviceInfo` sent by frontend
 */
export function buildDeviceFingerprint(req, clientData = {}) {
    const ua = req.headers['user-agent'] || '';
    const ip =
        req.headers['x-forwarded-for']?.split(',')[0]?.trim()
        || req.headers['x-real-ip']
        || req.socket?.remoteAddress
        || '';

    /** Sent only by AIPC Expo/React Native client — never by the web SPA (prevents misclassification). */
    const hdrPlatform = String(req.headers['x-aipc-platform'] || req.headers['x-aipc-client'] || '')
        .trim()
        .toLowerCase();
    const nativeSurface = ['expo', 'react-native', 'native'].includes(hdrPlatform);

    const safeClient = sanitizeFingerprintPayload(clientData);
    const parsed = parseUserAgent(ua);
    const geo = resolveGeo(ip);

    const headerAppVer = String(req.headers['x-app-version'] || '').trim().slice(0, 20);
    const resolvedAppVersion = String(safeClient.appVersion || headerAppVer || '').trim().slice(0, 20);

    const trustClientHardware =
        nativeSurface
        || !!(safeClient.model || safeClient.brand || safeClient.os || safeClient.screenResolution || safeClient.networkType);

    let deviceType = safeClient.deviceType || parsed.deviceType;

    if (nativeSurface && (deviceType === 'desktop' || deviceType === 'unknown')) {
        if (safeClient.deviceType && safeClient.deviceType !== 'unknown') {
            deviceType = safeClient.deviceType;
        } else {
            deviceType = 'mobile';
        }
    }

    const os = trustClientHardware ? (safeClient.os || parsed.os || '') : (parsed.os || safeClient.os || '');
    const osVersion = trustClientHardware
        ? (safeClient.osVersion || parsed.osVersion || '')
        : (parsed.osVersion || safeClient.osVersion || '');

    let mergedBrowser = trustClientHardware
        ? (String(safeClient.browser || '').trim() || parsed.browser || '')
        : (parsed.browser || String(safeClient.browser || '').trim());
    if (!mergedBrowser && nativeSurface) mergedBrowser = 'Native app';

    const model = trustClientHardware ? (safeClient.model || parsed.model || '') : (parsed.model || safeClient.model || '');

    const browserVersion = trustClientHardware
        ? (String(safeClient.browserVersion || '').trim() || parsed.browserVersion || '')
        : (parsed.browserVersion || String(safeClient.browserVersion || '').trim());

    const hasGps =
        typeof safeClient.gpsLat === 'number'
        && Number.isFinite(safeClient.gpsLat)
        && typeof safeClient.gpsLng === 'number'
        && Number.isFinite(safeClient.gpsLng);

    const gpsCity = String(safeClient.city || '').trim();
    const gpsCountry = String(safeClient.country || '').trim();

    return {
        deviceType,
        os: os.substring(0, 50),
        osVersion: osVersion.substring(0, 30),
        browser: String(mergedBrowser || '').substring(0, 50),
        browserVersion: browserVersion.substring(0, 20),
        screenResolution: safeClient.screenResolution || '',
        model: model.substring(0, 100),
        brand: safeClient.brand || '',
        appVersion: resolvedAppVersion,
        lastIp: ip.substring(0, 45),
        isp: safeClient.isp || safeClient.carrier || geo.isp || '',
        networkType: safeClient.networkType || safeClient.effectiveType || '',
        gpsLat: hasGps ? safeClient.gpsLat : null,
        gpsLng: hasGps ? safeClient.gpsLng : null,
        address: String(safeClient.address || '').trim().slice(0, 240),
        placeName: String(safeClient.placeName || '').trim().slice(0, 160),
        region: String(safeClient.region || '').trim().slice(0, 80),
        district: String(safeClient.district || '').trim().slice(0, 80),
        postalCode: String(safeClient.postalCode || '').trim().slice(0, 20),
        city: hasGps && gpsCity ? gpsCity : (geo.city || gpsCity || ''),
        country: hasGps && gpsCountry ? gpsCountry : (geo.country || gpsCountry || 'IN'),
        updatedAt: new Date(),
    };
}
