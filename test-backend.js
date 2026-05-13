import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import fs from 'fs';
import FormData from 'form-data';
import path from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config'; 

// 🌍 CONFIGURATION
const PORT = process.env.PORT || 5000;
const BASE_URL = `http://localhost:${PORT}/api/v1/banks`;
const TEST_FILE_NAME = 'test_questions.json';

// 🛠️ Path Setup
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 👤 TEMPORARY USER SCHEMA (Updated to match DB constraints)
const userSchema = new mongoose.Schema({
    name: String,
    email: String,
    role: { type: String, default: 'student' },
    googleId: String,
    userId: String, // ✅ ADDED: To satisfy unique index
    isVerified: { type: Boolean, default: true } // ✅ Added just in case
}, { strict: false }); // Allows saving fields even if schema is slightly different

// Check if model exists before compiling
const User = mongoose.models.User || mongoose.model('User', userSchema);

// 🧪 DUMMY DATA
const dummyQuestions = [
    { 
        question: "Is the database happy?", 
        options: ["Yes", "No"], 
        correctAnswer: "Yes",
        explanation: "Because userId is unique now."
    }
];

async function runTest() {
    console.log(`\n🚀 STARTING REAL-DB USER TEST (FIXED ID)...\n`);

    let tempUserId = null;
    let bankId = null;

    try {
        // ---------------------------------------------------------
        // 1️⃣ STEP 1: CONNECT & CREATE USER
        // ---------------------------------------------------------
        console.log("🔌 Step 1: Connecting to Database...");
        if (!process.env.MONGO_URI) throw new Error("❌ MONGO_URI missing in .env");

        await mongoose.connect(process.env.MONGO_URI);
        console.log("   ✅ DB Connected.");

        // Generate a unique ID for this test run
        const uniqueRunId = Date.now().toString();

        // Create a temporary user with UNIQUE userId
        const tempUser = await User.create({
            name: "Titan AutoTester",
            email: `autotest_${uniqueRunId}@titan.com`,
            role: "admin",
            googleId: `google_${uniqueRunId}`,
            userId: `test_user_${uniqueRunId}`, // ✅ FIX: Unique userId provided
            isVerified: true
        });
        
        tempUserId = tempUser._id;
        console.log(`   ✅ Temporary User Created (ID: ${tempUserId})`);

        // Generate Token
        const token = jwt.sign(
            { id: tempUserId, role: tempUser.role }, 
            process.env.JWT_SECRET,
            { expiresIn: '1h' }
        );
        console.log("   ✅ Valid Token Generated.");

        // ---------------------------------------------------------
        // 2️⃣ STEP 2: PREPARE FILE
        // ---------------------------------------------------------
        fs.writeFileSync(TEST_FILE_NAME, JSON.stringify(dummyQuestions, null, 2));
        console.log("✅ Step 2: Dummy file created.");

        // ---------------------------------------------------------
        // 3️⃣ STEP 3: UPLOAD (With Valid Token)
        // ---------------------------------------------------------
        console.log("⏳ Step 3: Uploading Bank...");
        
        const form = new FormData();
        const filePath = path.join(__dirname, TEST_FILE_NAME);
        
        form.append('file', fs.createReadStream(filePath));
        form.append('title', `Real User Test Bank ${uniqueRunId}`);
        form.append('category', 'Automated Testing');

        const uploadRes = await axios.post(`${BASE_URL}/upload`, form, {
            headers: { 
                ...form.getHeaders(),
                Authorization: `Bearer ${token}`
            }
        });

        if (uploadRes.data.success) {
            bankId = uploadRes.data.bankId;
            console.log(`✅ Step 3: Upload Success! Bank ID: ${bankId}`);
        } else {
            throw new Error("Upload failed: " + JSON.stringify(uploadRes.data));
        }

        // ---------------------------------------------------------
        // 4️⃣ STEP 4: CLEANUP (Delete Bank & User)
        // ---------------------------------------------------------
        console.log("⏳ Step 4: Cleaning up...");
        
        // Delete Bank via API
        await axios.delete(`${BASE_URL}/${bankId}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        console.log("   ✅ Test Bank Deleted.");

        console.log("\n🎉 TEST SUCCESS! EVERYTHING IS WORKING! 🎉");

    } catch (error) {
        console.error("\n❌ TEST FAILED ❌");
        if (error.response) {
            console.error("🔴 Status:", error.response.status);
            console.error("🔴 Message:", JSON.stringify(error.response.data));
        } else {
            console.error("🔴 Error:", error.message);
        }
    } finally {
        // Final Cleanup: Delete User directly from DB
        if (tempUserId) {
            await User.findByIdAndDelete(tempUserId);
            console.log("🧹 Cleanup: Temporary User Deleted from DB.");
        }
        if (fs.existsSync(TEST_FILE_NAME)) fs.unlinkSync(TEST_FILE_NAME);
        await mongoose.connection.close();
    }
}

runTest();
