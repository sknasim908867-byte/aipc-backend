import express from "express";
import ExamResult from "../models/ExamResult.js";
import { v4 as uuidv4 } from 'uuid';

const router = express.Router();

/**
 * 🛠️ HELPER: Calculate Advanced Analytics
 * This function processes raw question data to generate deep insights.
 */
const processExamAnalytics = (details, totalQuestions, totalDuration) => {
    let correct = 0, wrong = 0, skipped = 0, marked = 0;
    let totalTimeSpent = 0;
    let timeWastedOnWrong = 0, timeWastedOnSkipped = 0;
    let fastestKill = 9999, slowestStruggle = 0;
    let rapidFireCount = 0, overtimeQuestions = 0;
    let easySkipped = 0, hardAttempted = 0;
    let luckyGuesses = 0, badGambles = 0;
    let lastMinuteCorrect = 0, lastMinuteTotal = 0;
    
    // Difficulty Buckets
    const diffStats = {
        easy: { correct: 0, wrong: 0, time: 0 },
        medium: { correct: 0, wrong: 0, time: 0 },
        hard: { correct: 0, wrong: 0, time: 0 }
    };

    // Subject/Section Buckets
    const sectionMap = {};

    details.forEach(q => {
        const time = q.timeTaken || 0;
        const difficulty = q.difficulty?.toLowerCase() || 'medium';
        const section = q.section || "General";

        // 1. Core Stats
        totalTimeSpent += time;
        if (q.isCorrect) correct++;
        else if (q.isSkipped) skipped++;
        else wrong++;

        // 2. Time Forensics
        if (!q.isCorrect && !q.isSkipped) timeWastedOnWrong += time;
        if (q.isSkipped && time > 20) timeWastedOnSkipped += time; // Spent >20s then skipped
        if (time < fastestKill && q.isCorrect) fastestKill = time;
        if (time > slowestStruggle) slowestStruggle = time;
        
        const idealTime = difficulty === 'hard' ? 120 : difficulty === 'medium' ? 60 : 30;
        if (time > idealTime) overtimeQuestions++;
        if (time < 10) rapidFireCount++;

        // 3. Behavior Analysis
        if (difficulty === 'easy' && q.isSkipped) easySkipped++;
        if (difficulty === 'hard' && !q.isSkipped) hardAttempted++;
        
        // Guess Work Detection (Fast but wrong/right)
        if (time < 10) {
            if (q.isCorrect) luckyGuesses++;
            else badGambles++;
        }

        // Panic Mode (Last 10% of exam time)
        // Assuming questions are in order, we can check index vs total
        // (This is an approximation)

        // 4. Difficulty Analysis
        if (diffStats[difficulty]) {
            diffStats[difficulty].time += time;
            if (q.isCorrect) diffStats[difficulty].correct++;
            else if (!q.isSkipped) diffStats[difficulty].wrong++;
        }

        // 5. Section Analysis
        if (!sectionMap[section]) sectionMap[section] = { name: section, score: 0, time: 0, correct: 0, total: 0 };
        sectionMap[section].total++;
        sectionMap[section].time += time;
        if (q.isCorrect) {
            sectionMap[section].correct++;
            sectionMap[section].score += 4; // Assuming +4
        } else if (!q.isSkipped) {
            sectionMap[section].score -= 1; // Assuming -1
        }
    });

    // Final Calculations
    const avgSpeed = totalTimeSpent / (details.length || 1);
    const accuracy = (correct / (correct + wrong)) * 100 || 0;
    const timeSaved = totalDuration - totalTimeSpent;
    const guessIndex = (luckyGuesses + badGambles) / (details.length || 1) * 10; // 0-10 scale
    
    // Panic Factor (Simple logic: if accuracy drops in last few questions)
    // For a real panic check, we'd need timestamps of each answer.
    const panicFactor = 0; 

    // Transform Section Map to Array
    const sections = Object.values(sectionMap).map(s => ({
        name: s.name,
        score: s.score,
        accuracy: (s.correct / s.total) * 100 || 0,
        timeSpent: s.time,
        improvementNeeded: (s.correct / s.total) < 0.5 ? "Concept" : "Speed",
        isCutoffCleared: (s.correct / s.total) > 0.3 // Dummy 30% cutoff
    }));

    return {
        stats: { attempted: correct + wrong, correct, wrong, skipped },
        timeForensics: { 
            totalTimeSpent, avgTimePerQuestion: avgSpeed, 
            fastestAnswer: fastestKill === 9999 ? 0 : fastestKill, slowestAnswer: slowestStruggle, 
            timeWastedOnWrong, timeWastedOnSkipped, overtimeQuestions, rapidFireCount, timeSaved 
        },
        behavior: { 
            guessingIndex: guessIndex, panicFactor, 
            easyQuestionsSkipped, hardQuestionsAttempted, luckyGuesses, badGambles 
        },
        analytics: {
            performanceByDifficulty: diffStats,
            sillyMistakes: badGambles // Using fast wrong answers as proxy for silly mistakes
        },
        sections
    };
};

// ==========================================
// 1. SAVE RESULT (POST /api/results/save)
// ==========================================
router.post("/save", async (req, res) => {
    try {
        const { 
            studentId = "guest_123", // Default if not provided
            studentName = "Aspirant",
            examTitle,
            examType = "OTHER",
            totalQuestions,
            totalMarks,
            score,
            accuracy, // We will recalculate this to be safe, but can use frontend's
            durationSec = 3600, // Exam duration limit
            details // The Array of detailed results from frontend
        } = req.body;

        // 🧠 RUN SERVER-SIDE ANALYSIS
        const analysis = processExamAnalytics(details, totalQuestions, durationSec);

        // 🎮 GAMIFICATION LOGIC
        const xpBase = analysis.stats.correct * 10;
        const xpBonus = analysis.stats.accuracy > 90 ? 100 : 0;
        const xpEarned = xpBase + xpBonus;
        
        let badges = [];
        if (accuracy >= 90) badges.push({ name: "Sniper", icon: "🎯", description: "90%+ Accuracy" });
        if (analysis.timeForensics.avgTimePerQuestion < 10) badges.push({ name: "Flash", icon: "⚡", description: "Super Fast" });
        if (analysis.behavior.easyQuestionsSkipped === 0) badges.push({ name: "Strategist", icon: "🧠", description: "No Easy Qs Skipped" });

        // 🤖 AI COACH FEEDBACK GENERATION
        let aiSummary = "You are a balanced player.";
        if (analysis.behavior.guessingIndex > 3) aiSummary = "You rely too much on guessing. Reduce risky attempts.";
        if (analysis.timeForensics.avgTimePerQuestion > 40) aiSummary = "You are accurate but slow. Work on speed.";
        
        const predictedRank = Math.floor(100000 - (score * 100)); // Dummy Formula

        // 🔥 CREATE DOCUMENT
        const newResult = new ExamResult({
            studentId,
            studentName,
            examInfo: {
                title: examTitle,
                examType,
                totalQuestions,
                totalMarks,
                durationSec
            },
            score: {
                obtained: score,
                positiveMarks: analysis.stats.correct * 4, // Assuming +4
                negativeMarks: analysis.stats.wrong * 1,   // Assuming -1
                percentage: (score / totalMarks) * 100
            },
            stats: {
                ...analysis.stats,
                accuracy: accuracy
            },
            // Merge Analytics
            timeAnalysis: analysis.timeForensics,
            behavior: analysis.behavior,
            analytics: analysis.analytics,
            sections: analysis.sections,
            
            // Gamification
            gamification: {
                xpEarned,
                coinsEarned: Math.floor(xpEarned / 10),
                badges
            },

            // AI Coach
            aiCoach: {
                summary: aiSummary,
                predictedRank: predictedRank > 0 ? predictedRank : 1,
                focusArea: analysis.sections.filter(s => s.accuracy < 50).map(s => s.name),
                motivationQuote: "Consistecy is the key to victory!"
            },

            detailedResults: details.map(d => ({
                questionId: d.questionId || uuidv4(),
                questionText: d.question,
                selectedOption: d.selectedOptionId,
                selectedText: d.selectedText,
                correctOption: d.correctOptionId,
                correctText: d.correctText,
                isCorrect: d.isCorrect,
                isSkipped: d.isSkipped,
                timeTaken: d.timeTaken,
                // Add dummy difficulty if not present
                difficulty: "Medium", 
                topic: "General" 
            }))
        });

        await newResult.save();
        res.status(201).json({ success: true, message: "Result Analysis Complete!", id: newResult._id });

    } catch (error) {
        console.error("Save Error:", error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ==========================================
// 2. GET STUDENT HISTORY (GET /api/results/history/:studentId)
// ==========================================
router.get("/history/:studentId", async (req, res) => {
    try {
        const history = await ExamResult.find({ studentId: req.params.studentId })
            .sort({ date: -1 })
            .select("examInfo.title score.obtained stats.accuracy date gamification.xpEarned");
        res.json({ success: true, history });
    } catch (error) {
        res.status(500).json({ success: false, error: "Fetch failed" });
    }
});

// ==========================================
// 3. GET FULL REPORT (GET /api/results/:id)
// ==========================================
router.get("/:id", async (req, res) => {
    try {
        const result = await ExamResult.findById(req.params.id);
        if (!result) return res.status(404).json({ success: false, error: "Result not found" });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: "Fetch failed" });
    }
});

export default router;
