/**
 * AI job status polling — GET /api/v1/ai/status/:jobId
 */
import {
    getAiJobById,
    normalizeJobState,
} from "../queues/aiJobQueue.js";

export async function getAiJobStatus(req, res) {
    try {
        const jobId = String(req.params?.jobId || "").trim();
        if (!jobId) {
            return res.status(400).json({ success: false, message: "jobId is required." });
        }

        const job = await getAiJobById(jobId);
        if (!job) {
            return res.status(404).json({ success: false, message: "Job not found." });
        }

        const ownerId = String(job.data?.userId || "");
        const requesterId = String(req.user?.id || req.user?._id || "");
        if (!ownerId || ownerId !== requesterId) {
            return res.status(403).json({ success: false, message: "Forbidden." });
        }

        const rawState = await job.getState();
        const status = normalizeJobState(rawState);
        const payload = {
            success: true,
            jobId: String(job.id),
            name: job.name,
            status,
            rawState,
            progress: job.progress ?? null,
            createdAt: job.timestamp ? new Date(job.timestamp).toISOString() : null,
            finishedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
        };

        if (status === "completed") {
            payload.result = job.returnvalue ?? null;
        } else if (status === "failed") {
            payload.error = job.failedReason || "Job failed.";
        }

        return res.json(payload);
    } catch (err) {
        return res.status(500).json({
            success: false,
            message: err?.message || "Could not fetch job status.",
        });
    }
}
