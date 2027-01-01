/**

 * ========================================================================================================

 * 🤖 AI TUTOR MANAGER — DYNAMIC AI GATEWAY (MongoDB-Driven Cascade)

 * ========================================================================================================

 * Author     : Nasim Bhay

 * Strategy   : Active providers from DB, cascade order Groq→Gemini→OpenRouter→SambaNova; per-provider key rotation (ApiKeyRotator).

 * Cost Model : Each DB provider is tried only after the previous exhausts all configured keys.

 * ========================================================================================================

 */



import axios from 'axios';

import { defaultTutorModelForProviderKey, geminiDefaultModel, openRouterDefaultModel, sambaNovaDefaultModel } from '../config/aiConfig.js';

import { getActiveAiProvidersCached } from './aiProviderCascadeCache.js';

import AiProviderConfig from '../models/AiProviderConfig.js';

import { collectEnvKeys, collectEnvKeysForText, collectTextGeminiKeys, tryKeys, ALL_KEYS_EXHAUSTED } from './ApiKeyRotator.js';

import { logAiTutorUsageSafe } from './aiTutorUsageLogger.js';

import { normalizeProviderKey } from './aiProviderCascadeSort.js';

import {

    AIPC_MAM_PERSONA,

    normalizeTutorReplyLanguage,

    buildTutorLanguageInstruction,

    isTutorGibberish,

} from '../utils/tutorPersona.js';

import {

    coerceTutorText,

    formatTutorOptionsBlock,

    isTutorExplanationGrounded,

} from '../utils/tutorMcqContext.js';

import { getMaxTokensForLanguage, isResponseTruncated, getRetryTokenBudget, signalTruncated } from '../utils/tokenUtils.js';



/** 0.45 — natural, warm, student-friendly explanations while staying accurate. */

const TUTOR_LLM_TEMPERATURE = 0.45;

/** Allow 1500–2500 output tokens to complete without axios aborting early. */
const TUTOR_PROVIDER_TIMEOUT_MS = 30_000;



const ENV_GROQ = 'GROQ_KEY';

const ENV_GEMINI = 'GEMINI_KEY';

const ENV_OPENROUTER = 'OPENROUTER_KEY';

const ENV_SAMBANOVA = 'SAMBANOVA_KEY';



const keyStatus = (envRoot) => {

    const keys = envRoot === ENV_GEMINI ? collectTextGeminiKeys() : collectEnvKeys(envRoot);

    if (!keys.length) return '❌ MISSING';

    const n = keys.length;

    return `✅ ${n} key(s) (${String(keys[0]).slice(0, 8)}…)`;

};

console.log('┌─────────────────────────────────────────────────────────┐');

console.log('│  🤖 AITutorManager — KEY DIAGNOSTICS (per provider)     │');

console.log(`│  GROQ_KEY_*         : ${keyStatus(ENV_GROQ)}`.padEnd(60) + '│');

console.log(`│  GEMINI_KEY_*       : ${keyStatus(ENV_GEMINI)}`.padEnd(60) + '│');

console.log(`│  OPENROUTER_KEY_*   : ${keyStatus(ENV_OPENROUTER)}`.padEnd(60) + '│');

console.log(`│  SAMBANOVA_KEY_*    : ${keyStatus(ENV_SAMBANOVA)}`.padEnd(60) + '│');

console.log('└─────────────────────────────────────────────────────────┘');



function isNoStudentAnswer(userOption) {

    const u = coerceTutorText(userOption).toLowerCase();

    if (!u) return true;

    if (u === "''" || u === '""' || u === "('')" || u === '(empty)') return true;



    const needles = [

        'nothing (student skipped',

        'student skipped',

        'skipped this question',

        'did not answer',

        'no answer',

        'not answered',

        'left blank',

        'blank (',

        'unattempted',

        'not attempted',

    ];

    if (needles.some((n) => u.includes(n))) return true;

    if (u === '-' || u === '—' || u === 'n/a' || u === 'na') return true;

    if (u === 'skipped' || u === '(skipped)') return true;

    return false;

}



/**

 * System message: persona + rules (once). User message: MCQ facts only.

 */

function cleanTutorOutput(raw) {
    return String(raw || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<think>[\s\S]*/gi, '')
        .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-z]*\n?/gi, '').replace(/```/g, ''))
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/^\s*#{1,4}\s+/gm, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

function buildTutorSystemPrompt({
    replyLanguage,
    detailLevel,
    isFreechat,
    noAnswer,
    hasMcqOptions = false,
    studentFirstName = 'Friend',
    targetExam = '',
    subject = '',
}) {
    const langInstr = buildTutorLanguageInstruction(replyLanguage);
    const learnerName = String(studentFirstName || 'Friend').trim() || 'Friend';
    const cleanExam = String(targetExam || '').replace(/^others:\s*/i, '').trim();
    const cleanSubject = String(subject || '').trim();
    const examContext = cleanExam
        ? `Target exam: ${cleanExam}${cleanSubject ? ` · Subject: ${cleanSubject}` : ''}.`
        : cleanSubject
            ? `Subject: ${cleanSubject}.`
            : 'Context: Indian competitive exam preparation.';

    const nameRule = learnerName !== 'Friend'
        ? `The learner's first name is ${learnerName}. Greet/address them warmly and naturally by name where helpful — never say "Student".`
        : 'Address the learner warmly like an encouraging mentor — never say "Student".';

    let task;
    if (isFreechat) {
        task = 'Give a clear, satisfying answer (4–6 complete sentences): start with the direct answer, explain the "why" or core concept simply, add one relatable example or memory trick, and finish with a short exam tip. Do not leave any thought incomplete.';
    } else if (detailLevel === 'deep') {
        task = noAnswer
            ? 'Explain thoroughly in 5–7 complete sentences: (1) direct answer and why it is right; (2) simple concept or formula; (3) one quick memory trick or analogy; (4) one exam trap to avoid.'
            : hasMcqOptions
              ? 'Explain thoroughly in 5–7 complete sentences: (1) why the official correct option is right — name it clearly; (2) why the learner\'s pick was wrong (or note skipping is fine); (3) briefly explain why the other options fall short; (4) give one quick exam tip or memory trick.'
              : 'Explain thoroughly in 4–6 complete sentences: why the official correct answer is right, the mistake to avoid, and one crisp memory trick.';
    } else {
        const structure = hasMcqOptions
            ? 'Explain clearly in 4–5 complete sentences: (1) state the official correct answer and WHY it is right; (2) gently explain why the learner\'s choice was wrong (or why skipping happens); (3) contrast with the key distractor option; (4) end with one short memory trick or exam tip.'
            : 'Explain clearly in 3–5 complete sentences: why the official answer is right, the core concept behind it, and one practical exam tip.';
        task = noAnswer ? `Reassure warmly that skipping is smart when unsure, then ${structure}` : structure;
    }

    return [
        AIPC_MAM_PERSONA,
        nameRule,
        examContext,
        'ACCURACY RULE: Base MCQ explanations strictly on the provided question and options. Always confirm the official correct answer exactly as given — never argue for a different option.',
        'CLARITY RULE: Write warm, human, easy-to-follow plain text without markdown asterisks (**), hashtags (#), code blocks, or robotic filler.',
        langInstr,
        task,
        'Every sentence must be grammatically complete.',
    ].join('\n');

}



/**

 * User message: structured MCQ context (clear boundaries for Llama 3.1 8B).

 */

function buildTutorUserPrompt(questionText, correctOption, userOption, opts = {}) {

    const isFreechat = Boolean(opts.isFreechat);
    const learnerName = String(opts.studentFirstName || 'Friend').trim() || 'Friend';

    const q = coerceTutorText(questionText);

    const correct = coerceTutorText(correctOption, 'the correct option');

    const userAns = coerceTutorText(userOption);

    const optionsBlock = formatTutorOptionsBlock(opts.options || []);



    if (isFreechat) {

        return ['### Student question', q || '(no text provided)', ''].join('\n');

    }



    const lines = ['### Question', q || '(no question stem — use the correct answer below).'];

    if (optionsBlock) {

        lines.push('', '### Options', optionsBlock);

    }

    lines.push(

        '',

        '### Official correct answer',

        correct,

        '',

        '### Learner attempt',

        isNoStudentAnswer(userOption)

            ? `${learnerName} skipped this question (no penalty — normal).`

            : userAns || '(not recorded)',

    );

    const correctNorm = correct.toLowerCase();
    const userNorm = userAns.toLowerCase();
    const distractors = (opts.options || [])
        .map((o) => coerceTutorText(o?.text ?? o))
        .filter((t) => t && t.toLowerCase() !== correctNorm && (!userNorm || t.toLowerCase() !== userNorm));
    if (distractors.length) {
        lines.push('', '### Other options (must explain why these are wrong)', ...distractors.map((t) => `- ${t}`));
    }

    return lines.join('\n');

}



const buildGibberishRetrySystemPrompt = (baseSystem) =>

    `${baseSystem}\n\nRETRY: Your last reply was completely unreadable. Reply ONLY in the target language specified above — clear, fluent, and naturally spoken. No random characters, no keyboard smashes. 2-3 complete sentences only.`;



// ── Low-level HTTP: system + user messages ───────────────────────────────────



const groqRequest = async (systemPrompt, userPrompt, apiKey, modelId, maxTokens = 210) => {

    const mid = modelId || defaultTutorModelForProviderKey('groq');

    console.log(`  📡 [Groq] api.groq.com — temp=${TUTOR_LLM_TEMPERATURE}, max_tokens=${maxTokens}`);

    const t0 = Date.now();

    const { data } = await axios.post(

        'https://api.groq.com/openai/v1/chat/completions',

        {

            model: mid,

            messages: [

                { role: 'system', content: systemPrompt },

                { role: 'user', content: userPrompt },

            ],

            max_tokens: maxTokens,

            temperature: TUTOR_LLM_TEMPERATURE,

        },

        {

            headers: {

                Authorization: `Bearer ${apiKey}`,

                'Content-Type': 'application/json',

            },

            timeout: TUTOR_PROVIDER_TIMEOUT_MS,

        }

    );

    const ms = Date.now() - t0;

    const text = data.choices?.[0]?.message?.content?.trim();

    if (!text) {

        console.error('  ❌ [Groq] Empty response. Raw:', JSON.stringify(data).slice(0, 300));

        throw new Error('Groq returned an empty response.');

    }

    console.log(`  ✅ [Groq] Success in ${ms}ms — ${text.length} chars`);

    const u = data.usage;

    return {

        text,

        usage: u

            ? {

                promptTokens: u.prompt_tokens,

                completionTokens: u.completion_tokens,

                totalTokens: u.total_tokens,

            }

            : null,

        latencyMs: ms,

    };

};



const geminiRequest = async (systemPrompt, userPrompt, apiKey, modelId, maxTokens = 210) => {

    const mid = modelId || geminiDefaultModel;

    console.log(`  📡 [Gemini] — temp=${TUTOR_LLM_TEMPERATURE}, max_tokens=${maxTokens}`);

    const t0 = Date.now();

    const combined = `${systemPrompt}\n\n---\n\n${userPrompt}`;

    const { data } = await axios.post(

        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mid)}:generateContent?key=${apiKey}`,

        {

            contents: [{ parts: [{ text: combined }] }],

            generationConfig: {

                maxOutputTokens: maxTokens,

                temperature: TUTOR_LLM_TEMPERATURE,

            },

        },

        {

            headers: { 'Content-Type': 'application/json' },

            timeout: TUTOR_PROVIDER_TIMEOUT_MS,

        }

    );

    const ms = Date.now() - t0;

    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();

    if (!text) {

        console.error('  ❌ [Gemini] Empty response. Raw:', JSON.stringify(data).slice(0, 300));

        throw new Error('Gemini returned an empty response.');

    }

    console.log(`  ✅ [Gemini] Success in ${ms}ms — ${text.length} chars`);

    const um = data.usageMetadata;

    return {

        text,

        usage: um

            ? {

                promptTokens: um.promptTokenCount,

                completionTokens: um.candidatesTokenCount,

                totalTokens: um.totalTokenCount,

            }

            : null,

        latencyMs: ms,

    };

};



const openRouterRequest = async (systemPrompt, userPrompt, apiKey, modelId, maxTokens = 210) => {

    const mid = modelId || openRouterDefaultModel;

    console.log(`  📡 [OpenRouter] — temp=${TUTOR_LLM_TEMPERATURE}`);

    const t0 = Date.now();

    const { data } = await axios.post(

        'https://openrouter.ai/api/v1/chat/completions',

        {

            model: mid,

            messages: [

                { role: 'system', content: systemPrompt },

                { role: 'user', content: userPrompt },

            ],

            max_tokens: maxTokens,

            temperature: TUTOR_LLM_TEMPERATURE,

        },

        {

            headers: {

                Authorization: `Bearer ${apiKey}`,

                'Content-Type': 'application/json',

                'HTTP-Referer': 'https://aipcportal.in',

                'X-Title': 'AIPC Portal AI Tutor',

            },

            timeout: TUTOR_PROVIDER_TIMEOUT_MS,

        }

    );

    const ms = Date.now() - t0;

    const text = data.choices?.[0]?.message?.content?.trim();

    if (!text) {

        console.error('  ❌ [OpenRouter] Empty response. Raw:', JSON.stringify(data).slice(0, 300));

        throw new Error('OpenRouter returned an empty response.');

    }

    console.log(`  ✅ [OpenRouter] Success in ${ms}ms — ${text.length} chars`);

    const u = data.usage;

    return {

        text,

        usage: u

            ? {

                promptTokens: u.prompt_tokens,

                completionTokens: u.completion_tokens,

                totalTokens: u.total_tokens,

            }

            : null,

        latencyMs: ms,

    };

};



const sambaNovaRequest = async (systemPrompt, userPrompt, apiKey, modelId, maxTokens = 210) => {

    const mid = modelId || sambaNovaDefaultModel;

    console.log(`  📡 [SambaNova] — temp=${TUTOR_LLM_TEMPERATURE}`);

    const t0 = Date.now();

    const { data } = await axios.post(

        'https://api.sambanova.ai/v1/chat/completions',

        {

            model: mid,

            messages: [

                { role: 'system', content: systemPrompt },

                { role: 'user', content: userPrompt },

            ],

            max_tokens: maxTokens,

            temperature: TUTOR_LLM_TEMPERATURE,

        },

        {

            headers: {

                Authorization: `Bearer ${apiKey}`,

                'Content-Type': 'application/json',

            },

            timeout: TUTOR_PROVIDER_TIMEOUT_MS,

        }

    );

    const ms = Date.now() - t0;

    const text = data.choices?.[0]?.message?.content?.trim();

    if (!text) {

        console.error('  ❌ [SambaNova] Empty response. Raw:', JSON.stringify(data).slice(0, 300));

        throw new Error('SambaNova returned an empty response.');

    }

    console.log(`  ✅ [SambaNova] Success in ${ms}ms — ${text.length} chars`);

    const u = data.usage;

    return {

        text,

        usage: u

            ? {

                promptTokens: u.prompt_tokens,

                completionTokens: u.completion_tokens,

                totalTokens: u.total_tokens,

            }

            : null,

        latencyMs: ms,

    };

};



const PROVIDER_ENV_ROOT = {

    groq: ENV_GROQ,

    gemini: ENV_GEMINI,

    openrouter: ENV_OPENROUTER,

    sambanova: ENV_SAMBANOVA,

};



function runTutorProvider(normId, systemPrompt, userPrompt, tutorModelOverride, maxOutputTokens = 480) {

    const modelId =

        (tutorModelOverride || '').trim() || defaultTutorModelForProviderKey(normId);

    switch (normId) {

        case 'groq':

            return tryKeys(collectEnvKeys(ENV_GROQ), (key, i) =>

                groqRequest(systemPrompt, userPrompt, key, modelId, maxOutputTokens).then((r) => ({

                    ...r,

                    keySlot: i + 1,

                    model: modelId,

                }))

            );

        case 'gemini':

            return tryKeys(collectEnvKeysForText(ENV_GEMINI), (key, i) =>

                geminiRequest(systemPrompt, userPrompt, key, modelId, maxOutputTokens).then((r) => ({

                    ...r,

                    keySlot: i + 1,

                    model: modelId,

                }))

            );

        case 'openrouter':

            return tryKeys(collectEnvKeys(ENV_OPENROUTER), (key, i) =>

                openRouterRequest(systemPrompt, userPrompt, key, modelId, maxOutputTokens).then((r) => ({

                    ...r,

                    keySlot: i + 1,

                    model: modelId,

                }))

            );

        case 'sambanova':

            return tryKeys(collectEnvKeys(ENV_SAMBANOVA), (key, i) =>

                sambaNovaRequest(systemPrompt, userPrompt, key, modelId, maxOutputTokens).then((r) => ({

                    ...r,

                    keySlot: i + 1,

                    model: modelId,

                }))

            );

        default:

            return Promise.reject(new Error(`Unknown tutor provider: ${normId}`));

    }

}



function resolveProviderSlot(providerName) {

    const id = normalizeProviderKey(providerName);

    return {

        normId: id,

        envRoot: PROVIDER_ENV_ROOT[id] ?? null,

    };

}



export const getAIExplanation = async ({

    questionText,

    correctOption,

    userOption,

    options = [],

    userId,

    detailLevel = 'concise',

    replyLanguage,

    isFreechat = false,

    studentFirstName = 'Friend',

    targetExam = '',

    subject = '',

}) => {

    const safeReplyLanguage = normalizeTutorReplyLanguage(replyLanguage);

    const tutorDetailLevel = detailLevel === 'deep' ? 'deep' : 'concise';

    const noAnswer = isFreechat ? false : isNoStudentAnswer(userOption);



    const hasMcqOptions = !isFreechat && Array.isArray(options) && options.length > 0;

    const systemPrompt = buildTutorSystemPrompt({

        replyLanguage: safeReplyLanguage,

        detailLevel: tutorDetailLevel,

        isFreechat,

        noAnswer,

        hasMcqOptions,

        studentFirstName,

        targetExam,

        subject,

    });

    const userPrompt = buildTutorUserPrompt(questionText, correctOption, userOption, {

        isFreechat,

        options,

        studentFirstName,

    });



    const maxOutTokens = getMaxTokensForLanguage(safeReplyLanguage, tutorDetailLevel);



    const providers = await getActiveAiProvidersCached();



    console.log('');

    console.log('╔══════════════════════════════════════════════════════════╗');

    console.log('║  🤖 AITutor Dynamic Gateway — DB cascade + key rotation ║');

    console.log(`║  Question (60c): "${coerceTutorText(questionText).slice(0, 60)}"`.padEnd(62) + '║');

    console.log(`║  Correct Ans   : "${coerceTutorText(correctOption).slice(0, 55)}"`.padEnd(62) + '║');

    console.log(`║  Student Ans   : "${coerceTutorText(userOption || 'skipped').slice(0, 55)}"`.padEnd(62) + '║');

    console.log(`║  Language      : "${safeReplyLanguage || 'auto→English fallback'}"`.padEnd(62) + '║');

    console.log(`║  Temperature   : ${TUTOR_LLM_TEMPERATURE}`.padEnd(62) + '║');

    console.log(`║  Active tiers  : ${providers.map((p) => p.providerName).join(' → ') || '(none)'}`.padEnd(62) + '║');

    console.log('╚══════════════════════════════════════════════════════════╝');



    if (!providers.length) {

        throw new Error('AI tutor has no active providers configured.');

    }

    const qForGrounding = coerceTutorText(questionText);
    const correctForGrounding = coerceTutorText(correctOption, 'the correct option');

    /** Best grounded readable response when all tiers fail strict checks. */
    let lastPlausible = null;



    for (let i = 0; i < providers.length; i += 1) {

        const row = providers[i];

        const { providerName, _id, tutorModel } = row;

        const { normId, envRoot } = resolveProviderSlot(providerName);



        if (!envRoot) continue;

        const keys =
            envRoot === ENV_GEMINI ? collectTextGeminiKeys() : collectEnvKeys(envRoot);

        if (!keys.length) continue;



        try {

            console.log(`🔷 [Gateway ${i + 1}/${providers.length}] ${providerName} (${keys.length} key(s))...`);

            let result = await runTutorProvider(normId, systemPrompt, userPrompt, tutorModel, maxOutTokens);
            let explanationText = cleanTutorOutput(result.text);

            const maybeGibberish =
                isTutorGibberish(explanationText) &&
                !isTutorExplanationGrounded(qForGrounding, correctForGrounding, explanationText);
            if (maybeGibberish) {
                console.warn(`⚠️  [Gateway] Gibberish — retry`);
                try {
                    const retry = await runTutorProvider(
                        normId,
                        buildGibberishRetrySystemPrompt(systemPrompt),
                        userPrompt,
                        tutorModel,
                        maxOutTokens,
                    );
                    const cleanedRetry = cleanTutorOutput(retry?.text);
                    if (
                        cleanedRetry &&
                        (!isTutorGibberish(cleanedRetry) ||
                            isTutorExplanationGrounded(qForGrounding, correctForGrounding, cleanedRetry))
                    ) {
                        result = retry;
                        explanationText = cleanedRetry;
                    }
                } catch (e) {
                    console.warn(`⚠️  [Gateway] Gibberish retry failed: ${e.message}`);
                }
            }

            const adequateLength = explanationText.length >= 40;
            const truncated = isResponseTruncated(explanationText);
            const readable =
                !isTutorGibberish(explanationText) ||
                isTutorExplanationGrounded(qForGrounding, correctForGrounding, explanationText);
            if (adequateLength && readable && !truncated) {
                const groundedFast =
                    isFreechat ||
                    isTutorExplanationGrounded(qForGrounding, correctForGrounding, explanationText);
                if (!groundedFast) {
                    console.warn(`⚠️  [Gateway] ${providerName} off-topic / ungrounded — next provider`);
                    continue;
                }
                logAiTutorUsageSafe({
                    provider: providerName,
                    userId,
                    usage: result.usage,
                    latencyMs: result.latencyMs,
                    promptLen: systemPrompt.length + userPrompt.length,
                    completionLen: explanationText.length,
                    keySlot: result.keySlot,
                    model: result.model,
                });
                console.log(`🏆 [Gateway] Success (fast path): ${providerName} (${explanationText.length} chars)\n`);
                return { explanationText, generatedBy: providerName };
            }

            if (truncated) {
                const retryTokens = getRetryTokenBudget(maxOutTokens);
                try {
                    const retryResult = await runTutorProvider(normId, systemPrompt, userPrompt, tutorModel, retryTokens);
                    const cleanedRetry = cleanTutorOutput(retryResult?.text);
                    if (cleanedRetry && !isResponseTruncated(cleanedRetry)) {
                        result = retryResult;
                        explanationText = cleanedRetry;
                    } else if (cleanedRetry && cleanedRetry.length > explanationText.length) {
                        result = retryResult;
                        explanationText = signalTruncated(cleanedRetry);
                    } else {
                        explanationText = signalTruncated(explanationText);
                    }
                } catch {
                    explanationText = signalTruncated(explanationText);
                }
            }

            if (
                isTutorGibberish(explanationText) &&
                !isTutorExplanationGrounded(qForGrounding, correctForGrounding, explanationText)
            ) {
                console.warn(`⚠️  [Gateway] ${providerName} still gibberish — next provider`);
                continue;
            }

            const grounded =
                isFreechat ||
                isTutorExplanationGrounded(qForGrounding, correctForGrounding, explanationText);
            if (!grounded) {
                console.warn(`⚠️  [Gateway] ${providerName} off-topic / ungrounded — next provider`);
                continue;
            }

            if (!isTutorGibberish(explanationText) && explanationText.length >= 12) {
                lastPlausible = { explanationText, generatedBy: providerName };
            }

            logAiTutorUsageSafe({

                provider: providerName,

                userId,

                usage: result.usage,

                latencyMs: result.latencyMs,

                promptLen: systemPrompt.length + userPrompt.length,

                completionLen: explanationText.length,

                keySlot: result.keySlot,

                model: result.model,

            });

            console.log(`🏆 [Gateway] Success: ${providerName} (${explanationText.length} chars)\n`);

            return { explanationText, generatedBy: providerName };

        } catch (err) {

            const detail =

                err.response?.data?.error?.message ||

                err.response?.data?.message ||

                err.message ||

                String(err);

            if (err.code === ALL_KEYS_EXHAUSTED) {

                await AiProviderConfig.updateOne({ _id }, { $inc: { errorCount: 1 } });

            }

            console.warn(`⚠️  [Gateway ${i + 1}/${providers.length}] ${providerName} failed — ${detail}`);

        }

    }

    if (lastPlausible) {
        console.warn('⚠️  [Gateway] Fallback — returning best readable explanation');
        return lastPlausible;
    }

    throw new Error('All AI providers failed. Please try again shortly.');

};


