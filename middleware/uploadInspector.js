/**
 * 🕵️‍♂️ UPLOAD INSPECTOR (DATA DEBUGGER)
 * এটি রিকোয়েস্ট প্রসেস করার আগে ডাটা চেক করে কনসোলে রিপোর্ট দেবে।
 */
export const inspectUploadData = (req, res, next) => {
    try {
        console.log("\n🕵️‍♂️ ================== UPLOAD DATA INSPECTION ================== 🕵️‍♂️");
        
        const { title, questions, isPartial, chunkIndex } = req.body;

        console.log(`📦 Exam Title: "${title}"`);
        console.log(`🧩 Chunk Info: ${isPartial ? `Chunk ${chunkIndex}` : "Full Upload"}`);
        console.log(`🔢 Total Questions Received: ${questions?.length || 0}`);

        if (questions && questions.length > 0) {
            const sampleQ = questions[0];
            console.log("\n🔍 --- SAMPLE QUESTION 1 ANALYSIS ---");
            console.log(`📝 Text: "${sampleQ.text || sampleQ.question?.substring(0, 50)}..."`);
            
            // Analyze Options
            if (sampleQ.options && Array.isArray(sampleQ.options)) {
                console.log(`🔠 Options Found: ${sampleQ.options.length}`);
                
                sampleQ.options.forEach((opt, i) => {
                    const isCorrectType = typeof opt.isCorrect;
                    const isCorrectVal = opt.isCorrect;
                    
                    console.log(`   ➤ Option ${i + 1}:`);
                    console.log(`      - Text: "${typeof opt === 'object' ? opt.text : opt}"`);
                    console.log(`      - isCorrect Type: [${isCorrectType}]`);
                    console.log(`      - isCorrect Value: ${isCorrectVal} ${isCorrectVal === true ? '✅ (VALID)' : '❌'}`);
                });

                // Check for fallback Answer Key
                const answerKey = sampleQ.answer || sampleQ.correct;
                console.log(`🔑 Fallback Answer Key: ${answerKey ? `"${answerKey}"` : "NONE"}`);
            } else {
                console.warn("⚠️ NO OPTIONS ARRAY FOUND!");
            }
        } else {
            console.warn("⚠️ NO QUESTIONS IN PAYLOAD!");
        }

        console.log("=================================================================\n");
        
        next(); // পাস করে কন্ট্রোলারে পাঠাও
    } catch (e) {
        console.error("Inspector Error:", e);
        next();
    }
};
