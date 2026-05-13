import * as examService from "./exam.service.js";
import { sanitizeForStudent } from "./exam.sanitizer.js";

/**
 * 🎮 START PRACTICE CONTROLLER
 * Handles: POST /api/banks/practice/:id
 */
export const startPractice = async (req, res) => {
    const { id } = req.params;
    const { studentId, count = 10 } = req.body;

    // 1. Input Validation
    if (!studentId) {
        return res.status(400).json({ error: "studentId is required" });
    }

    // 2. Safety Cap (Prevent Server Overload)
    const safeCount = Math.min(parseInt(count) || 10, 50);

    try {
        // 3. Call Service Engine
        const result = await examService.generatePracticeBatch(studentId, id, safeCount);
        
        // 4. Handle Finished State
        // 🛡️ Defensive Check: Trust result.finished only if no questions returned
        if (result.finished || !result.questions || result.questions.length === 0) {
            return res.json({ 
                success: false, 
                finished: true, 
                message: "🎉 No new questions available. Reset to practice again!" 
            });
        }

        // 5. Send Sanitized Response
        res.json({ 
            success: true, 
            questions: sanitizeForStudent(result.questions), 
            title: result.title 
        });

    } catch (e) {
        console.error("[Exam-Controller] Error:", e.message);
        // Hide internal errors from client for security
        res.status(500).json({ error: "Internal Engine Error" });
    }
};

/**
 * 🔄 RESET CONTROLLER
 * Handles: POST /api/banks/practice/reset/:id
 */
export const resetSession = async (req, res) => {
    const { studentId } = req.body;
    const { id } = req.params;

    if (!studentId) {
        return res.status(400).json({ error: "Student ID Required" });
    }

    try {
        await examService.resetSession(studentId, id);
        res.json({ success: true, message: "Practice history reset successfully." });
    } catch (e) { 
        console.error("[Exam-Reset] Error:", e.message);
        res.status(500).json({ error: "Failed to reset session." }); 
    }
};
