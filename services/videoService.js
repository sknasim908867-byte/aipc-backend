/**
 * HLS transcoding (MP4 → .m3u8 + 3s .ts segments) and upload to R2 under stories/hls/[video_id]/.
 * Requires ffmpeg on PATH or bundled via @ffmpeg-installer/ffmpeg.
 *
 * **Offload heavy work to the client when possible:** set `STORY_SERVER_HLS_TRANSCODE=false` in the
 * API environment so `storyController` skips this pipeline (app uploads zip/MP4-only). Optional
 * `STORY_SERVER_TRIM=false` skips server-side trim; the app must send the final clip.
 */
import fs from "fs/promises";
import { createReadStream } from "fs";
import path from "path";
import os from "os";
import { spawn } from "child_process";
import ffmpeg from "fluent-ffmpeg";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import ffprobeInstaller from "@ffprobe-installer/ffprobe";
import { putR2Object, R2_CONTEXT_FEED } from "./r2Storage.js";

const TS_CACHE_CONTROL = "public, max-age=31536000, immutable";
const M3U8_CACHE_CONTROL = "public, max-age=60";

ffmpeg.setFfmpegPath(process.env.FFMPEG_PATH || ffmpegInstaller.path);
ffmpeg.setFfprobePath(process.env.FFPROBE_PATH || ffprobeInstaller.path);

function sanitizeVideoId(id) {
    const s = String(id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!s || s.length < 8) {
        throw new Error("Invalid video_id for HLS prefix");
    }
    return s.slice(0, 128);
}

function hlsHeight() {
    const h = Number(process.env.VIDEO_HLS_HEIGHT);
    if (h === 480) return 480;
    return 360;
}

/**
 * @param {string} inputPath
 * @returns {Promise<number>} duration in seconds
 */
export function probeDurationSec(inputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(inputPath, (err, data) => {
            if (err) {
                reject(err);
                return;
            }
            const d = Number(data?.format?.duration);
            if (!Number.isFinite(d) || d <= 0) {
                reject(new Error("Could not read video duration"));
                return;
            }
            resolve(d);
        });
    });
}

/**
 * 2×2 PNG as raw base64 (client: data:image/png;base64,...).
 * @param {string} inputPath
 */
/**
 * Lossless-trim wrapper: stream-copy segment [startMs, endMs] from source MP4 to a temp file.
 * Used when the app embeds `trim:start-end` in story `text` (see storyController).
 *
 * @param {string} inputPath
 * @param {number} startMs
 * @param {number} endMs
 * @returns {Promise<string>} path to new .mp4 (caller must unlink)
 */
export async function trimMp4ToTempFile(inputPath, startMs, endMs) {
    const startSec = Math.max(0, Number(startMs) / 1000);
    const durSec = Math.max(0.1, (Number(endMs) - Number(startMs)) / 1000);
    const outPath = path.join(
        os.tmpdir(),
        `aipc_trim_${Date.now()}_${Math.random().toString(36).slice(2, 10)}.mp4`
    );

    await new Promise((resolve, reject) => {
        ffmpeg(inputPath)
            .inputOptions(["-ss", String(startSec)])
            .outputOptions([
                "-t",
                String(durSec),
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
            ])
            .output(outPath)
            .on("end", () => resolve())
            .on("error", (err) => reject(err))
            .run();
    });

    return outPath;
}

export function extractFirstFrame2x2PngBase64(inputPath) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        const ffPath = process.env.FFMPEG_PATH || ffmpegInstaller.path;
        const args = [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            inputPath,
            "-vf",
            "scale=2:2",
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "-",
        ];
        const child = spawn(ffPath, args, { stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", (c) => chunks.push(c));
        child.stderr.on("data", () => {});
        child.on("error", reject);
        child.on("close", (code) => {
            if (code !== 0) {
                reject(new Error(`ffmpeg 2x2 thumbnail exited ${code}`));
                return;
            }
            const buf = Buffer.concat(chunks);
            if (!buf.length) {
                reject(new Error("Empty thumbnail buffer"));
                return;
            }
            resolve(buf.toString("base64"));
        });
    });
}

/**
 * Transcode to HLS in a temp dir, upload to R2 stories/hls/{videoId}/.
 * @param {string} inputPath - local MP4 path
 * @param {string} videoId - folder segment under stories/hls/
 * @returns {Promise<{ hlsMasterUrl: string, durationSec: number, firstFrameBlurB64: string }>}
 */
export async function transcodeMp4ToHlsAndUpload(inputPath, videoId) {
    const id = sanitizeVideoId(videoId);
    const workDir = path.join(os.tmpdir(), `aipc_hls_${id}_${Date.now()}`);
    await fs.mkdir(workDir, { recursive: true });
    const outM3u8 = path.join(workDir, "index.m3u8");
    const segmentPattern = path.join(workDir, "seg_%03d.ts").replace(/\\/g, "/");
    const height = hlsHeight();

    const [durationSec, firstFrameBlurB64] = await Promise.all([
        probeDurationSec(inputPath),
        extractFirstFrame2x2PngBase64(inputPath).catch(() => ""),
    ]);

    /** FLAW-01 FIX: 60-second hard timeout — kills ffmpeg if it hangs on a corrupted file. */
    const TRANSCODE_TIMEOUT_MS = 60_000;
    await new Promise((resolve, reject) => {
        const command = ffmpeg(inputPath)
            .outputOptions([
                "-vf",
                `scale=-2:${height}`,
                "-c:v",
                "libx264",
                "-profile:v",
                "baseline",
                "-level",
                "3.0",
                "-preset",
                "veryfast",
                "-crf",
                "23",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-ac",
                "2",
                "-f",
                "hls",
                "-hls_time",
                "3",
                "-hls_list_size",
                "0",
                "-hls_segment_filename",
                segmentPattern,
                "-start_number",
                "0",
            ])
            .output(outM3u8)
            .on("end", () => {
                clearTimeout(killTimer);
                resolve();
            })
            .on("error", (err) => {
                clearTimeout(killTimer);
                reject(err);
            });

        const killTimer = setTimeout(() => {
            try { command.kill("SIGKILL"); } catch (_) {}
            reject(new Error("ffmpeg transcode timed out after 60s — file may be corrupted"));
        }, TRANSCODE_TIMEOUT_MS);

        command.run();
    });

    const names = await fs.readdir(workDir);
    const tsFiles = names.filter((n) => n.endsWith(".ts")).sort();
    const m3u8Files = names.filter((n) => n.endsWith(".m3u8"));

    const prefix = `stories/hls/${id}`;

    for (const name of tsFiles) {
        const local = path.join(workDir, name);
        const key = `${prefix}/${name}`;
        await putR2Object({
            key,
            body: createReadStream(local),
            contentType: "video/mp2t",
            cacheControl: TS_CACHE_CONTROL,
            context: R2_CONTEXT_FEED,
        });
    }

    for (const name of m3u8Files) {
        const local = path.join(workDir, name);
        const key = `${prefix}/${name}`;
        await putR2Object({
            key,
            body: createReadStream(local),
            contentType: "application/vnd.apple.mpegurl",
            cacheControl: M3U8_CACHE_CONTROL,
            context: R2_CONTEXT_FEED,
        });
    }

    await fs.rm(workDir, { recursive: true, force: true });

    const basePublic = (process.env.FEED_R2_PUBLIC_URL || "").replace(/\/+$/, "");
    const hlsMasterUrl = `${basePublic}/${prefix}/index.m3u8`;

    return {
        hlsMasterUrl,
        durationSec,
        firstFrameBlurB64: firstFrameBlurB64 || "",
    };
}
