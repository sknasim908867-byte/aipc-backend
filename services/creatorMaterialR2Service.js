/**
 * =============================================================================
 * Private Gzip → Cloudflare R2 Service for Teacher Study Materials / PDFs
 * =============================================================================
 *  • Always compresses bytes with gzip (level 6) before storing in R2
 *  • MongoDB only keeps lightweight pointer metadata (`r2Key`, byte sizes, ratio)
 *  • Serves files strictly through authenticated backend stream (`GetObjectCommand`)
 *    so permanent public R2 URLs are NEVER exposed to students (anti-piracy!)
 */

import crypto from 'crypto';
import zlib from 'zlib';
import { promisify } from 'util';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

let _s3 = null;

function getBucket() {
    return process.env.R2_BUCKET_NAME || process.env.FEED_R2_BUCKET || 'aipc-results';
}

function getClient() {
    if (_s3) return _s3;
    const endpoint = process.env.R2_ENDPOINT || process.env.FEED_R2_ENDPOINT;
    const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.FEED_R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.FEED_R2_SECRET_ACCESS_KEY;
    if (!endpoint || !accessKeyId || !secretAccessKey) {
        return null;
    }
    _s3 = new S3Client({
        region: 'auto',
        endpoint,
        credentials: { accessKeyId, secretAccessKey },
        maxAttempts: 2,
    });
    return _s3;
}

export function isTeacherR2Configured() {
    return Boolean(getClient());
}

/**
 * Compresses raw PDF/note buffer using gzip and uploads privately to Cloudflare R2.
 */
export async function uploadCompressedMaterialToR2({ creatorCode, fileBuffer, mimeType = 'application/pdf' }) {
    const client = getClient();
    if (!client) {
        const err = new Error('Cloud storage (R2) is not configured on the server.');
        err.statusCode = 503;
        throw err;
    }

    const rawBuf = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(fileBuffer);
    const originalBytes = rawBuf.length;
    const gzipped = await gzipAsync(rawBuf, { level: 6 });
    const compressedBytes = gzipped.length;
    const compressionRatioPct = originalBytes > 0
        ? Math.max(0, Math.round(((originalBytes - compressedBytes) / originalBytes) * 100))
        : 0;

    const safeCode = String(creatorCode || 'TCH').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const ext = mimeType === 'application/pdf' ? 'pdf' : 'bin';
    const rand = crypto.randomBytes(6).toString('hex');
    const r2Key = `teacher-materials/${safeCode}/${Date.now()}-${rand}.${ext}.gz`;

    await client.send(
        new PutObjectCommand({
            Bucket: getBucket(),
            Key: r2Key,
            Body: gzipped,
            ContentType: mimeType,
            ContentEncoding: 'gzip',
            CacheControl: 'private, no-store',
        })
    );

    return {
        r2Key,
        originalBytes,
        compressedBytes,
        compressionRatioPct,
    };
}

/**
 * Downloads private object from Cloudflare R2 and transparently gunzips if gzipped.
 */
export async function fetchDecompressedMaterialFromR2(r2Key) {
    const client = getClient();
    if (!client) {
        const err = new Error('Cloud storage (R2) is not configured on the server.');
        err.statusCode = 503;
        throw err;
    }
    const resp = await client.send(
        new GetObjectCommand({
            Bucket: getBucket(),
            Key: r2Key,
        })
    );
    const chunks = [];
    for await (const chunk of resp.Body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    let buf = Buffer.concat(chunks);
    // Check gzip magic bytes (0x1f 0x8b) before decompressing
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
        buf = await gunzipAsync(buf);
    }
    return {
        buffer: buf,
        contentType: resp.ContentType || 'application/pdf',
    };
}

export async function deleteMaterialFromR2(r2Key) {
    if (!r2Key) return;
    const client = getClient();
    if (!client) return;
    try {
        await client.send(new DeleteObjectCommand({ Bucket: getBucket(), Key: r2Key }));
    } catch {
        /* ignore cleanup errors */
    }
}
