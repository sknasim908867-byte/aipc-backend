import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";
import dotenv from "dotenv";
dotenv.config();

const r2 = new S3Client({
    region: "auto",
    endpoint: process.env.R2_ENDPOINT,
    credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
});

async function listFiles() {
    console.log("🔍 Checking Titan R2 Bucket Storage...");
    try {
        const command = new ListObjectsV2Command({
            Bucket: process.env.R2_BUCKET_NAME,
        });
        const response = await r2.send(command);
        
        if (!response.Contents || response.Contents.length === 0) {
            console.log("⚠️ Bucket ইজ এম্পটি! কোনো ফাইল পাওয়া যায়নি।");
        } else {
            console.log(`✅ মোট ${response.Contents.length} টি ফাইল পাওয়া গেছে:\n`);
            response.Contents.forEach((file) => {
                console.log(`📄 ফাইল: ${file.Key} | সাইজ: ${(file.Size / 1024).toFixed(2)} KB | তারিখ: ${file.LastModified}`);
            });
        }
    } catch (err) {
        console.error("❌ R2 কানেকশন এরর:", err.message);
    }
}

listFiles();
