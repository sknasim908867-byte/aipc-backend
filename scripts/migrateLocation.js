/**
 * Backfill locationGeo from legacy deviceFingerprint GPS fields.
 * Run: node scripts/migrateLocation.js
 *
 * Safety: only sets locationGeo when it is currently missing or has no coordinates.
 */
import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/userModel.js";
import { buildLocationGeoPoint } from "../utils/locationGeo.js";

const BATCH_SIZE = 500;

function hasValidLegacyGps(fp) {
    return (
        fp
        && Number.isFinite(fp.gpsLat)
        && Number.isFinite(fp.gpsLng)
    );
}

function isLocationGeoMissing(user) {
    const coords = user?.locationGeo?.coordinates;
    return !Array.isArray(coords) || coords.length !== 2;
}

async function main() {
    const mongoUri = process.env.MONGO_URI;
    if (!mongoUri) {
        throw new Error("MONGO_URI is required.");
    }

    await mongoose.connect(mongoUri);

    let scanned = 0;
    let updated = 0;
    let skipped = 0;

    const filter = {
        "deviceFingerprint.gpsLat": { $exists: true, $type: "number" },
        "deviceFingerprint.gpsLng": { $exists: true, $type: "number" },
        $or: [
            { locationGeo: { $exists: false } },
            { locationGeo: null },
            { "locationGeo.coordinates": { $exists: false } },
            { "locationGeo.coordinates": { $size: 0 } },
        ],
    };

    const missingGeoClause = {
        $or: [
            { locationGeo: { $exists: false } },
            { locationGeo: null },
            { "locationGeo.coordinates": { $exists: false } },
            { "locationGeo.coordinates": { $size: 0 } },
        ],
    };

    const cursor = User.find(filter)
        .select("_id deviceFingerprint locationGeo")
        .lean()
        .cursor({ batchSize: BATCH_SIZE });

    try {
        for await (const user of cursor) {
            scanned += 1;

            if (!isLocationGeoMissing(user)) {
                skipped += 1;
                continue;
            }

            const fp = user.deviceFingerprint;
            if (!hasValidLegacyGps(fp)) {
                skipped += 1;
                continue;
            }

            const locationGeo = buildLocationGeoPoint(fp.gpsLat, fp.gpsLng);

            await User.updateOne(
                {
                    _id: user._id,
                    ...missingGeoClause,
                },
                { $set: { locationGeo } },
            );

            updated += 1;

            if (updated % 100 === 0) {
                console.log(`[migrateLocation] progress: updated=${updated}, scanned=${scanned}`);
            }
        }
    } finally {
        await cursor.close().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }

    console.log(
        `[migrateLocation] Done. scanned=${scanned}, updated=${updated}, skipped=${skipped}`,
    );
}

main().catch((err) => {
    console.error("[migrateLocation] Failed:", err?.message || err);
    process.exit(1);
});
