/**
 * Lean result storage — offload detailed answer reports to R2 when question count exceeds threshold.
 */
import crypto from 'crypto';
import zlib from 'zlib';
import { promisify } from 'util';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

const gzipAsync = promisify(zlib.gzip);

export const HEAVY_REPORT_QUESTION_THRESHOLD = 10;

const R2_BUCKET = process.env.R2_BUCKET_NAME || 'aipc-results';
const R2_PUBLIC_URL = process.env.R2_PUBLIC_URL;

export const isResultCloudEnabled = !!(
  process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY
);

export const resultR2Client = isResultCloudEnabled
  ? new S3Client({
      region: 'auto',
      endpoint: process.env.R2_ENDPOINT,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    })
  : null;

/**
 * Upload gzip JSON report when detailedReport.length > HEAVY_REPORT_QUESTION_THRESHOLD.
 * @returns {string|null} public R2 URL or null if kept inline
 */
export async function maybeUploadResultReportToR2({
  studentId,
  sessionId,
  detailedReport,
  meta = {},
  analysis = {},
}) {
  const count = Array.isArray(detailedReport) ? detailedReport.length : 0;
  if (
    !isResultCloudEnabled ||
    !resultR2Client ||
    count <= HEAVY_REPORT_QUESTION_THRESHOLD
  ) {
    return null;
  }

  const sid = sessionId || `sess_${crypto.randomUUID()}`;
  const r2Key = `results/${studentId}/${sid}.json.gz`;
  const rawPayload = JSON.stringify({
    report: detailedReport,
    meta,
    analysis,
  });
  const compressed = await gzipAsync(Buffer.from(rawPayload, 'utf-8'));
  await resultR2Client.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: r2Key,
      Body: compressed,
      ContentType: 'application/json',
      ContentEncoding: 'gzip',
    }),
  );
  return R2_PUBLIC_URL ? `${R2_PUBLIC_URL}/${r2Key}` : r2Key;
}

export async function deleteResultReportFromR2(fullReportUrl) {
  if (!isResultCloudEnabled || !resultR2Client || !fullReportUrl) return;
  let key = fullReportUrl;
  if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
  await resultR2Client.send(
    new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }),
  );
}

export { R2_BUCKET };
