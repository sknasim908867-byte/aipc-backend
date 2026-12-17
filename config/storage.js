import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { gzip } from "zlib";
import { promisify } from "util";
import dotenv from "dotenv";

const gzipAsync = promisify(gzip);

dotenv.config();

// ── R2 client (lazy-init so missing env vars don't crash local dev) ───────────
let _r2Client = null;
const getR2 = () => {
  if (!_r2Client && process.env.R2_ENDPOINT && process.env.R2_ACCESS_KEY_ID) {
    _r2Client = new S3Client({
      region: "auto",
      endpoint: process.env.R2_ENDPOINT,
      credentials: {
        accessKeyId:     process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return _r2Client;
};

/**
 * Returns true when a URL belongs to this R2 bucket.
 */
export const isR2Url = (url) =>
  Boolean(url && process.env.R2_PUBLIC_URL && url.startsWith(process.env.R2_PUBLIC_URL));

/**
 * 📤 Upload file to R2.
 * @param {string}        fileName    - R2 object key  (e.g. "avatars/user_123_1706789.jpg")
 * @param {Buffer|string} fileContent - File data
 * @param {string}        [mimeType]  - MIME type (auto-detected from extension if omitted)
 * @returns {string} Public URL
 */
export const uploadToR2 = async (fileName, fileContent, mimeType) => {
  const r2 = getR2();
  if (!r2 || !process.env.R2_BUCKET_NAME) {
    throw new Error(
      "R2 is not configured. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME in .env"
    );
  }

  const contentType =
    mimeType ||
    (fileName.endsWith(".json") ? "application/json" : "image/jpeg");

  await r2.send(
    new PutObjectCommand({
      Bucket:      process.env.R2_BUCKET_NAME,
      Key:         fileName,
      Body:        fileContent,
      ContentType: contentType,
    })
  );

  return `${process.env.R2_PUBLIC_URL}/${fileName}`;
};

/**
 * 📤 Gzip a buffer then upload to R2 (raw gzip bytes, no Content-Encoding header).
 * The key must end with ".gz" so the app knows to decompress it.
 * @param {string} fileName  - R2 object key, e.g. "avatars/user_123.webp.gz"
 * @param {Buffer} rawBuffer - Uncompressed content to gzip
 * @param {string} mimeType  - Original MIME before gzip (e.g. "image/webp")
 * @returns {string} Public URL
 */
export const uploadGzippedToR2 = async (fileName, rawBuffer, mimeType) => {
  const r2 = getR2();
  if (!r2 || !process.env.R2_BUCKET_NAME) {
    throw new Error("R2 is not configured. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME in .env");
  }
  const compressed = await gzipAsync(rawBuffer, { level: 6 });
  await r2.send(
    new PutObjectCommand({
      Bucket:      process.env.R2_BUCKET_NAME,
      Key:         fileName,
      Body:        compressed,
      ContentType: mimeType || "application/octet-stream",
    })
  );
  return `${process.env.R2_PUBLIC_URL}/${fileName}`;
};

/**
 * Upload client-pre-gzipped bytes (DM attachments — no server re-compress).
 */
export const uploadPreGzippedToR2 = async (fileName, gzipBuffer, mimeType) => {
  const r2 = getR2();
  if (!r2 || !process.env.R2_BUCKET_NAME) {
    throw new Error("R2 is not configured. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME in .env");
  }
  await r2.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: fileName,
      Body: gzipBuffer,
      ContentType: mimeType || "application/octet-stream",
    })
  );
  return `${process.env.R2_PUBLIC_URL}/${fileName}`;
};

/**
 * 🗑️ Delete a file from R2 by its full public URL.
 * Silently skips if URL is not an R2 URL or R2 is not configured.
 * @param {string} fileUrl - Full public URL
 */
export const deleteFromR2 = async (fileUrl) => {
  try {
    if (!fileUrl || !isR2Url(fileUrl)) return false;

    const r2 = getR2();
    if (!r2 || !process.env.R2_BUCKET_NAME) return false;

    const fileKey = fileUrl.replace(`${process.env.R2_PUBLIC_URL}/`, "");
    console.log(`🗑️ [R2] Deleting: ${fileKey}`);

    await r2.send(
      new DeleteObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key:    fileKey,
      })
    );

    console.log("✅ [R2] Deleted successfully");
    return true;
  } catch (error) {
    console.error("❌ [R2] Delete Error:", error.message);
    return false;
  }
};
