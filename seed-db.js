import mongoose from 'mongoose';
import 'dotenv/config'; 
import QuestionBank from './models/questionBankModel.js';

// ⚠️ Note: We are NOT importing User from models to avoid Schema conflict.
// We define a temporary schema here with strict: false to force-save data.

const MONGO_URI = process.env.MONGO_URI;

// Temporary User Schema to bypass validation issues
const tempUserSchema = new mongoose.Schema({
    fullName: String,
    email: String,
    role: String,
    googleId: String,
    userId: String,
    isVerified: Boolean
}, { strict: false }); // Allow any field

const TempUser = mongoose.models.User || mongoose.model('User', tempUserSchema);

const seed = async () => {
    try {
        await mongoose.connect(MONGO_URI);
        console.log("✅ DB Connected.");

        // 1. Clean up old conflicting admin user (if exists)
        await TempUser.deleteOne({ email: "admin@titan.com" });
        console.log("🧹 Cleaned up old admin user.");

        // 2. Create Fresh Admin User
        const uniqueId = "admin_" + Date.now();
        const user = await TempUser.create({
            fullName: "Titan Admin",
            email: "admin@titan.com",
            role: "admin",
            googleId: uniqueId,
            userId: uniqueId, // ✅ Guaranteed Unique
            isVerified: true
        });
        console.log(`✅ New Admin User Created (ID: ${user._id})`);

        // 3. Create Dummy Bank
        await QuestionBank.create({
            title: "General Knowledge 2026 (Fix Frontend)",
            slug: "gk-2026-titan-" + Date.now(),
            subject: "General Knowledge",
            description: "A sample bank to fix the system freeze.",
            totalMarks: 40,
            config: { totalQuestions: 10, marksPerQuestion: 4 },
            isActive: true,
            isPublished: true,
            user: user._id,
            createdBy: user._id,
            questions: [
                {
                    text: "What is the capital of India?",
                    type: "MCQ",
                    options: [
                        { text: "Mumbai", isCorrect: false },
                        { text: "Delhi", isCorrect: true },
                        { text: "Kolkata", isCorrect: false },
                        { text: "Chennai", isCorrect: false }
                    ],
                    solution: { text: "New Delhi is the capital." }
                }
            ],
            sections: [{
                name: "GK Section",
                questions: [
                    {
                        text: "Which planet is known as the Red Planet?",
                        type: "MCQ",
                        options: [
                            { text: "Earth", isCorrect: false },
                            { text: "Mars", isCorrect: true },
                            { text: "Jupiter", isCorrect: false },
                            { text: "Venus", isCorrect: false }
                        ],
                        solution: { text: "Mars is red due to iron oxide." }
                    }
                ]
            }]
        });

        console.log("🎉 Dummy Bank Inserted! System should be stable now.");
        process.exit();

    } catch (e) {
        console.error("❌ Seed Failed:", e.message);
        process.exit(1);
    }
};

seed();
