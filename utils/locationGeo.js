/**
 * Privacy-first location helpers — grid snapping, movement threshold, GeoJSON points.
 * Coordinates follow GeoJSON: [longitude, latitude].
 */

/** ~500 m grid at mid-latitudes (0.005°). */
export const LOCATION_GRID_PRECISION = 0.005;

/** Skip DB write when movement is below this distance (meters). */
export const LOCATION_MOVEMENT_THRESHOLD_M = 100;

const EARTH_RADIUS_M = 6_371_000;

/**
 * Snap lat/lng to a fixed grid for privacy (~500 m cells).
 * @returns {{ lat: number, lng: number }}
 */
export function snapToGrid(lat, lng) {
    const latN = Number(lat);
    const lngN = Number(lng);
    if (!Number.isFinite(latN) || !Number.isFinite(lngN)) {
        throw new TypeError("snapToGrid requires finite lat/lng");
    }
    return {
        lat: Math.round(latN / LOCATION_GRID_PRECISION) * LOCATION_GRID_PRECISION,
        lng: Math.round(lngN / LOCATION_GRID_PRECISION) * LOCATION_GRID_PRECISION,
    };
}

/**
 * Haversine distance between two WGS84 points (meters).
 */
export function getDistanceInMeters(lat1, lon1, lat2, lon2) {
    const a1 = Number(lat1);
    const o1 = Number(lon1);
    const a2 = Number(lat2);
    const o2 = Number(lon2);
    if (![a1, o1, a2, o2].every(Number.isFinite)) {
        throw new TypeError("getDistanceInMeters requires finite coordinates");
    }

    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(a2 - a1);
    const dLon = toRad(o2 - o1);
    const sinDLat = Math.sin(dLat / 2);
    const sinDLon = Math.sin(dLon / 2);
    const h =
        sinDLat * sinDLat
        + Math.cos(toRad(a1)) * Math.cos(toRad(a2)) * sinDLon * sinDLon;
    return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * Read last stored position — prefers locationGeo, falls back to legacy fingerprint.
 * @returns {{ lat: number|null, lng: number|null }}
 */
export function resolveStoredCoords(user) {
    const geo = user?.locationGeo;
    if (Array.isArray(geo?.coordinates) && geo.coordinates.length === 2) {
        const [lng, lat] = geo.coordinates;
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
            return { lat, lng };
        }
    }

    const fp = user?.deviceFingerprint || {};
    if (Number.isFinite(fp.gpsLat) && Number.isFinite(fp.gpsLng)) {
        return { lat: fp.gpsLat, lng: fp.gpsLng };
    }

    return { lat: null, lng: null };
}

/**
 * Build a GeoJSON Point with grid-snapped coordinates [longitude, latitude].
 */
export function buildLocationGeoPoint(lat, lng) {
    const snapped = snapToGrid(lat, lng);
    return {
        type: "Point",
        coordinates: [snapped.lng, snapped.lat],
    };
}

/**
 * Apply movement threshold + grid snap to an incoming device fingerprint.
 * Mutates `fp` gpsLat/gpsLng when an update is applied (snapped) or skipped (preserved).
 *
 * @param {object|null|undefined} existingUser — lean User with deviceFingerprint + locationGeo
 * @param {object} fp — buildDeviceFingerprint output (mutated in place)
 * @returns {object|null} locationGeo document to $set, or null if no geo update
 */
export function applyLocationThreshold(existingUser, fp) {
    if (fp?.gpsLat == null || fp?.gpsLng == null) return null;
    if (!Number.isFinite(fp.gpsLat) || !Number.isFinite(fp.gpsLng)) return null;

    const newLat = fp.gpsLat;
    const newLng = fp.gpsLng;
    const old = resolveStoredCoords(existingUser);

    if (old.lat != null && old.lng != null) {
        const distanceM = getDistanceInMeters(old.lat, old.lng, newLat, newLng);
        if (distanceM < LOCATION_MOVEMENT_THRESHOLD_M) {
            fp.gpsLat = old.lat;
            fp.gpsLng = old.lng;
            return null;
        }
    }

    const point = buildLocationGeoPoint(newLat, newLng);
    fp.gpsLat = point.coordinates[1];
    fp.gpsLng = point.coordinates[0];
    return point;
}
