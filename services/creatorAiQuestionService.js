import { GoogleGenerativeAI } from '@google/generative-ai';
import { geminiDefaultModel, openRouterDefaultModel } from '../config/aiConfig.js';
import { collectTextGeminiKeys, collectEnvKeysForText } from './ApiKeyRotator.js';
import { generateMcqsFromText } from './aiGenerationService.js';

function cleanJsonArrayFromText(rawText = '') {
    let txt = String(rawText || '').trim();
    txt = txt.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    // Strip <think>...</think> blocks if emitted by reasoning models
    txt = txt.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

    try {
        const parsed = JSON.parse(txt);
        if (Array.isArray(parsed)) return parsed;
        if (Array.isArray(parsed?.questions)) return parsed.questions;
    } catch {
        // Fallback: slice outer JSON array or object
    }

    const objStart = txt.indexOf('{');
    const objEnd = txt.lastIndexOf('}');
    if (objStart >= 0 && objEnd > objStart) {
        try {
            const parsed = JSON.parse(txt.slice(objStart, objEnd + 1));
            if (Array.isArray(parsed?.questions)) return parsed.questions;
        } catch {
            // continue
        }
    }

    const arrStart = txt.indexOf('[');
    const arrEnd = txt.lastIndexOf(']');
    if (arrStart >= 0 && arrEnd > arrStart) {
        const parsed = JSON.parse(txt.slice(arrStart, arrEnd + 1));
        if (Array.isArray(parsed)) return parsed;
    }

    throw new Error('AI response could not be parsed as valid MCQ JSON.');
}

function normalizeAiQuestion(raw, fallbackSubject = 'General', fallbackDifficulty = 'Medium') {
    const questionText = String(raw?.questionText ?? raw?.question ?? '').trim();
    const rawOptions = Array.isArray(raw?.options) ? raw.options : [];
    const options = rawOptions.map((o) => String(o ?? '').trim()).filter(Boolean).slice(0, 6);
    if (!questionText || options.length < 2) return null;

    let correctIndex = Number(raw?.correctIndex ?? raw?.correctAnswer ?? raw?.answerIndex ?? 0);
    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) {
        const letter = String(raw?.correct ?? raw?.answer ?? '').trim().toUpperCase();
        const letterIdx = ['A', 'B', 'C', 'D', 'E', 'F'].indexOf(letter);
        correctIndex = letterIdx >= 0 && letterIdx < options.length ? letterIdx : 0;
    }

    const diffRaw = String(raw?.difficulty || fallbackDifficulty).trim();
    const difficulty = ['Easy', 'Medium', 'Hard'].includes(diffRaw) ? diffRaw : fallbackDifficulty;

    return {
        questionText: questionText.slice(0, 4000),
        options,
        correctIndex,
        explanation: String(raw?.explanation ?? '').trim().slice(0, 4000),
        subject: String(raw?.subject || fallbackSubject || 'General').trim().slice(0, 100),
        difficulty,
    };
}

function buildCreatorPrompt({ userPrompt, count, difficulty, language, subject, examTitle, orgName }) {
    return [
        `You are an expert Indian exam paper setter creating high-quality MCQs for "${orgName || 'a coaching institute'}" (Exam: "${examTitle || 'Mock Test'}").`,
        `Educator prompt / syllabus instructions:`,
        `"${String(userPrompt).trim()}"`,
        ``,
        `Requirements:`,
        `- Generate EXACTLY ${count} unique, accurate, exam-grade multiple-choice questions.`,
        `- Language: ${language || 'English'}. Write questionText, options, and explanation clearly in ${language || 'English'}.`,
        `- Default subject: ${subject || 'General'}.`,
        `- Difficulty target: ${difficulty || 'Medium'}.`,
        `- Each question MUST have exactly 4 distinct, realistic options.`,
        `- Provide a clear, concise explanation for the correct answer.`,
        `- correctIndex is 0-based (0=Option A, 1=Option B, 2=Option C, 3=Option D).`,
        ``,
        `Return ONLY a strict JSON object with NO markdown fences and NO extra text:`,
        `{"questions":[{"questionText":"...","options":["...","...","...","..."],"correctIndex":0,"explanation":"...","subject":"${subject || 'General'}","difficulty":"${difficulty || 'Medium'}"}]}`,
    ].join('\n');
}

async function callGeminiDirect(prompt) {
    const keys = [
        ...collectTextGeminiKeys(),
        ...(process.env.GEMINI_API_KEY ? [process.env.GEMINI_API_KEY.trim()] : []),
    ].filter(Boolean);
    const uniqueKeys = [...new Set(keys)];
    if (!uniqueKeys.length) throw new Error('Gemini API key is not configured on the server.');

    const modelName = process.env.GEMINI_MCQ_MODEL || geminiDefaultModel || 'gemini-2.5-flash';
    let lastErr;
    for (const key of uniqueKeys) {
        try {
            const genAI = new GoogleGenerativeAI(key);
            const model = genAI.getGenerativeModel({
                model: modelName,
                generationConfig: {
                    temperature: 0.4,
                    responseMimeType: 'application/json',
                },
            });
            const result = await Promise.race([
                model.generateContent(prompt),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('Gemini request timed out.')), 45_000)
                ),
            ]);
            const text = result.response.text();
            return { items: cleanJsonArrayFromText(text), providerUsed: `Gemini (${modelName})` };
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('Gemini failed.');
}

async function callOpenAiCompatible(prompt) {
    const openAiKey = (process.env.OPENAI_API_KEY || '').trim();
    if (openAiKey) {
        const model = (process.env.OPENAI_MCQ_MODEL || 'gpt-4o-mini').trim();
        const resp = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${openAiKey}`,
            },
            body: JSON.stringify({
                model,
                temperature: 0.4,
                response_format: { type: 'json_object' },
                messages: [
                    {
                        role: 'system',
                        content: 'You are an expert exam question setter. Return ONLY valid JSON matching {"questions":[...]}.',
                    },
                    { role: 'user', content: prompt },
                ],
            }),
            signal: AbortSignal.timeout(45_000),
        });
        if (!resp.ok) {
            const errTxt = await resp.text().catch(() => '');
            throw new Error(`OpenAI error (${resp.status}): ${errTxt.slice(0, 180)}`);
        }
        const data = await resp.json();
        const content = data?.choices?.[0]?.message?.content || '';
        return { items: cleanJsonArrayFromText(content), providerUsed: `OpenAI ChatGPT (${model})` };
    }

    // Fallback to OpenRouter GPT model if OpenRouter key is configured
    const orKeys = collectEnvKeysForText('OPENROUTER_KEY');
    if (orKeys.length) {
        const model = (process.env.OPENROUTER_CHATGPT_MODEL || 'openai/gpt-4o-mini').trim() || openRouterDefaultModel;
        const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${orKeys[0]}`,
            },
            body: JSON.stringify({
                model,
                temperature: 0.4,
                messages: [
                    {
                        role: 'system',
                        content: 'Return ONLY valid JSON matching {"questions":[...]}.',
                    },
                    { role: 'user', content: prompt },
                ],
            }),
            signal: AbortSignal.timeout(45_000),
        });
        if (!resp.ok) {
            const errTxt = await resp.text().catch(() => '');
            throw new Error(`OpenRouter ChatGPT error (${resp.status}): ${errTxt.slice(0, 180)}`);
        }
        const data = await resp.json();
        const content = data?.choices?.[0]?.message?.content || '';
        return { items: cleanJsonArrayFromText(content), providerUsed: `ChatGPT via OpenRouter (${model})` };
    }

    throw new Error('OpenAI / ChatGPT API key is not configured on the server.');
}

/**
 * Generate MCQs directly from a coaching center / YouTuber prompt.
 * Supports provider: 'auto' | 'gemini' | 'openai'
 */
export async function generateCreatorQuestionsFromPrompt({
    userPrompt,
    count = 10,
    difficulty = 'Medium',
    language = 'English',
    subject = 'General',
    provider = 'auto',
    examTitle = '',
    orgName = '',
}) {
    const cleanPrompt = String(userPrompt || '').trim();
    if (cleanPrompt.length < 8) {
        throw new Error('Please write a clear topic or instruction prompt (at least 8 characters).');
    }
    const safeCount = Math.max(1, Math.min(30, Number(count) || 10));
    const safeDifficulty = ['Easy', 'Medium', 'Hard'].includes(difficulty) ? difficulty : 'Medium';
    const fullPrompt = buildCreatorPrompt({
        userPrompt: cleanPrompt,
        count: safeCount,
        difficulty: safeDifficulty,
        language,
        subject,
        examTitle,
        orgName,
    });

    const pref = String(provider || 'auto').toLowerCase();
    let rawItems = [];
    let providerUsed = 'Auto AI';
    const fallbackNotes = [];

    if (pref === 'openai' || pref === 'chatgpt') {
        try {
            const r = await callOpenAiCompatible(fullPrompt);
            rawItems = r.items;
            providerUsed = r.providerUsed;
        } catch (err) {
            fallbackNotes.push(err?.message || 'ChatGPT unavailable');
        }
    } else if (pref === 'gemini') {
        try {
            const r = await callGeminiDirect(fullPrompt);
            rawItems = r.items;
            providerUsed = r.providerUsed;
        } catch (err) {
            fallbackNotes.push(err?.message || 'Gemini unavailable');
        }
    }

    // Auto mode OR graceful fallback when preferred provider fails / has no key
    if (!rawItems.length) {
        try {
            rawItems = await generateMcqsFromText({
                text: cleanPrompt,
                requestedQuestions: safeCount,
                targetExam: subject || examTitle || 'General',
                pageRange: 'prompt',
                promptOverride: fullPrompt,
            });
            providerUsed = fallbackNotes.length
                ? `Auto Fallback (${fallbackNotes[0]})`
                : 'AIPC Multi-AI (Gemini / Groq / OpenRouter)';
        } catch (cascadeErr) {
            if (!pref.includes('gemini')) {
                const gemRes = await callGeminiDirect(fullPrompt);
                rawItems = gemRes.items;
                providerUsed = gemRes.providerUsed;
            } else {
                throw cascadeErr;
            }
        }
    }

    const questions = rawItems
        .map((q) => normalizeAiQuestion(q, subject, safeDifficulty))
        .filter(Boolean)
        .slice(0, safeCount);

    if (!questions.length) {
        throw new Error('AI could not generate valid MCQs for this prompt. Please make your prompt more specific.');
    }

    return {
        questions,
        providerUsed,
    };
}
