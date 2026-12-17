/**
 * Extract client-packaged story video (video480.mp4 inside .zip) for server HLS pipeline.
 */
import fs from "fs";
import path from "path";
import os from "os";
import { promises as fsp } from "fs";
import AdmZip from "adm-zip";

const MP4_ENTRY_NAMES = ["video480.mp4", "video360.mp4"];

/**
 * @param {string} zipPath — multer temp path to .zip
 * @returns {Promise<string>} path to extracted .mp4 (caller must unlink)
 */
export async function extractMp4FromZipUpload(zipPath) {
    const zip = new AdmZip(zipPath);
    const entries = zip.getEntries();

    let entry = entries.find((e) => !e.isDirectory && MP4_ENTRY_NAMES.includes(e.entryName));
    if (!entry) {
        entry = entries.find(
            (e) => !e.isDirectory && /\.mp4$/i.test(e.entryName),
        );
    }
    if (!entry) {
        throw new Error("ZIP upload does not contain an MP4 video entry");
    }

    const outPath = path.join(
        os.tmpdir(),
        `aipc_zip_mp4_${Date.now()}_${Math.random().toString(36).slice(2, 10)}.mp4`,
    );

    const data = entry.getData();
    if (!data?.length) {
        throw new Error("ZIP MP4 entry is empty");
    }

    await fsp.writeFile(outPath, data);
    return outPath;
}

/**
 * @param {string} filePath
 */
export function safeUnlink(filePath) {
    if (!filePath) return;
    fs.unlink(filePath, () => {});
}
