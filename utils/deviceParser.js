/**
 * ======================================================================================
 * 📱 DEVICE PARSER — India IT Act 2000 §43A Compliant Data Collection
 * ======================================================================================
 * Parses User-Agent and combines with frontend-sent device data + IP geolocation.
 * All data collected with user consent per AIPC Privacy Policy.
 * ======================================================================================
 */

import geoip from 'geoip-lite';

// ─── UA Pattern Matchers ─────────────────────────────────────────────────────

const UA_PATTERNS = {
    // Device Type
    tv: /SmartTV|SMART-TV|HbbTV|NetCast|DLNA|GoogleTV|AppleTV|boxee|Kylo|Roku|DTV|AndroidTV|AFTB|AFTT|AFTS|Fire TV/i,
    tablet: /iPad|Android(?!.*Mobile)|Tablet|PlayBook|Silk/i,
    mobile: /Mobile|iPhone|iPod|BlackBerry|IEMobile|Opera Mini|Android.*Mobile|webOS/i,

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
    if (UA_PATTERNS.tv.test(ua))      deviceType = 'tv';
    else if (UA_PATTERNS.tablet.test(ua)) deviceType = 'tablet';
    else if (UA_PATTERNS.mobile.test(ua)) deviceType = 'mobile';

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
        const geo = geoip.lookup(cleanIp);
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
    const ua      = req.headers['user-agent'] || '';
    const ip      = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
                 || req.headers['x-real-ip']
                 || req.socket?.remoteAddress
                 || '';

    const parsed  = parseUserAgent(ua);
    const geo     = resolveGeo(ip);

    return {
        deviceType:       clientData.deviceType      || parsed.deviceType,
        os:               parsed.os                  || clientData.os || '',
        osVersion:        parsed.osVersion           || clientData.osVersion || '',
        browser:          parsed.browser             || '',
        browserVersion:   parsed.browserVersion      || '',
        screenResolution: clientData.screenResolution || '',
        model:            parsed.model               || clientData.model || '',
        brand:            clientData.brand           || '',
        appVersion:       clientData.appVersion      || (req.headers['x-app-version'] || ''),
        lastIp:           ip.substring(0, 45),
        isp:              clientData.isp             || clientData.carrier || geo.isp || '',
        networkType:      clientData.networkType     || clientData.effectiveType || '',
        gpsLat:           typeof clientData.gpsLat === 'number' ? clientData.gpsLat : null,
        gpsLng:           typeof clientData.gpsLng === 'number' ? clientData.gpsLng : null,
        city:             geo.city                   || clientData.city || '',
        country:          geo.country               || clientData.country || 'IN',
        updatedAt:        new Date(),
    };
}
