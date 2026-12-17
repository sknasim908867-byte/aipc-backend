/**
 * One-shot: allow browser fetch/img from aipcportal.in on the main R2 public bucket.
 * Run on VPS: node scripts/set-r2-cors.mjs
 */
import dotenv from "dotenv";
import { S3Client, PutBucketCorsCommand, GetBucketCorsCommand } from "@aws-sdk/client-s3";

dotenv.config();

const r2 = new S3Client({
  region: "auto",
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

const bucket = process.env.R2_BUCKET_NAME;
const origins = [
  "https://aipcportal.in",
  "https://www.aipcportal.in",
  "https://admin.aipcportal.in",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

const CORSConfiguration = {
  CORSRules: [
    {
      AllowedHeaders: ["*"],
      AllowedMethods: ["GET", "HEAD"],
      AllowedOrigins: origins,
      ExposeHeaders: ["ETag", "Content-Length", "Content-Type"],
      MaxAgeSeconds: 86400,
    },
  ],
};

try {
  const before = await r2.send(new GetBucketCorsCommand({ Bucket: bucket }));
  console.log("Before:", JSON.stringify(before.CORSRules, null, 2));
} catch (e) {
  console.log("Before: (none)", e.name);
}

await r2.send(new PutBucketCorsCommand({ Bucket: bucket, CORSConfiguration }));

const after = await r2.send(new GetBucketCorsCommand({ Bucket: bucket }));
console.log("After:", JSON.stringify(after.CORSRules, null, 2));
console.log("✅ R2 CORS updated for bucket:", bucket);
