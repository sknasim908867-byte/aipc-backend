/**
 * services/resumeService.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Gzip-compress a resume buffer and upload it to Cloudflare R2.
 *
 * Key strategy
 * ────────────
 *  • Deterministic key: resumes/user_<userId><ext>.gz
 *    Every new upload silently overwrites the previous one — no explicit
 *    DeleteObjectCommand is needed for the gzipped resume.
 *  • Old non-gzipped / timestamped uploads (legacy) are deleted via the
 *    deleteFromR2 helper from config/storage.js before the new upload.
 *  • The file is stored with ContentEncoding: "gzip" so browsers / CDNs
 *    decompress it transparently when the original MIME type is served.
 */

import { promisify }               from 'util';
import { gzip as _gzip }           from 'zlib';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import dotenv                      from 'dotenv';

dotenv.config();

const gzip = promisify(_gzip);

/** Lazy singleton R2 client (mirrors the pattern in config/storage.js). */
let _r2 = null;
function getR2() {
    if (!_r2 && process.env.R2_ENDPOINT && process.env.R2_ACCESS_KEY_ID) {
        _r2 = new S3Client({
            region:   'auto',
            endpoint: process.env.R2_ENDPOINT,
            credentials: {
                accessKeyId:     process.env.R2_ACCESS_KEY_ID,
                secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
            },
        });
    }
    return _r2;
}

/**
 * Build the deterministic R2 object key for a user's resume.
 * Example: resumes/user_64abc123.pdf.gz
 *
 * @param {string} userId - MongoDB ObjectId string
 * @param {string} ext    - Extension with leading dot: ".pdf" | ".docx"
 */
export function getResumeR2Key(userId, ext) {
    return `resumes/user_${userId}${ext}.gz`;
}

/**
 * Gzip a resume buffer at maximum compression and upload it to R2.
 *
 * The upload uses a consistent, predictable key so the PUT is an overwrite —
 * no delete step required for quota-controlled updates.
 *
 * @param {string} userId     - MongoDB ObjectId string
 * @param {Buffer} fileBuffer - Raw PDF / DOCX bytes
 * @param {string} ext        - Extension including dot, e.g. ".pdf"
 * @param {string} mimeType   - Original MIME type (used as ContentType header)
 * @returns {Promise<string>} Public CDN URL of the uploaded gzipped file
 */
export async function uploadGzippedResume(userId, fileBuffer, ext, mimeType) {
    const r2 = getR2();
    if (!r2 || !process.env.R2_BUCKET_NAME) {
        throw new Error(
            'R2 not configured. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME in .env'
        );
    }

    const compressed = await gzip(fileBuffer, { level: 9 });
    const key        = getResumeR2Key(userId, ext);

    await r2.send(
        new PutObjectCommand({
            Bucket:          process.env.R2_BUCKET_NAME,
            Key:             key,
            Body:            compressed,
            ContentType:     mimeType || 'application/octet-stream',
            ContentEncoding: 'gzip',
            Metadata: {
                originalExt: ext,
                uploadedAt:  new Date().toISOString(),
            },
        })
    );

    return `${process.env.R2_PUBLIC_URL}/${key}`;
}

/**
 * Upload a resume buffer already gzip-compressed on the client (no server re-compress).
 *
 * @param {string} userId
 * @param {Buffer} gzipBuffer
 * @param {string} ext
 * @param {string} mimeType
 * @returns {Promise<string>}
 */
export async function uploadPreGzippedResume(userId, gzipBuffer, ext, mimeType) {
    const r2 = getR2();
    if (!r2 || !process.env.R2_BUCKET_NAME) {
        throw new Error(
            'R2 not configured. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME in .env'
        );
    }

    const key = getResumeR2Key(userId, ext);

    await r2.send(
        new PutObjectCommand({
            Bucket:          process.env.R2_BUCKET_NAME,
            Key:             key,
            Body:            gzipBuffer,
            ContentType:     mimeType || 'application/octet-stream',
            ContentEncoding: 'gzip',
            Metadata: {
                originalExt: ext,
                uploadedAt:  new Date().toISOString(),
                clientGzip:  '1',
            },
        })
    );

    return `${process.env.R2_PUBLIC_URL}/${key}`;
}
