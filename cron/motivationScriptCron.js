/**
 * motivationScriptCron.js
 * ─────────────────────────────────────────────────────────────
 * Runs every day at 2:30 AM IST.
 *
 * What it does:
 *   1. Queries MongoDB for all (situation, language, persona) combos
 *      that have fewer than MIN_SCRIPTS approved scripts.
 *   2. For each low-stock combo, calls generateAndSave() via the
 *      AI waterfall (Groq → Gemini → OpenRouter → SambaNova).
 *   3. Logs a summary report.
 *
 * This keeps the motivation library self-growing without any
 * manual intervention. Over time the library will contain
 * thousands of unique, AI-generated scripts per language.
 * ─────────────────────────────────────────────────────────────
 */
import cron from 'node-cron';
import MotivationScript, { MOTIVATION_SITUATIONS, MOTIVATION_PERSONAS } from '../models/MotivationScript.js';
import { generateAndSave } from '../services/motivationGenerator.js';

const log = (...a) => console.log('[MotivCron]', ...a);

const MIN_SCRIPTS = 12;
const DELAY_MS    = 3000; // 3s between AI calls (rate limit safety)

// Priority languages — expand over time as DB fills up
const PRIORITY_LANGUAGES = [
    'english', 'hindi', 'bengali', 'tamil', 'telugu', 'kannada',
    'malayalam', 'marathi', 'gujarati', 'punjabi', 'odia', 'urdu',
    'nepali', 'assamese', 'bhojpuri', 'awadhi', 'maithili', 'dogri',
    'konkani', 'kashmiri', 'sindhi', 'sanskrit', 'santali',
    'manipuri (meitei)', 'mizo', 'khasi', 'garo', 'kokborok', 'tulu', 'bodo',
];

async function runMotivationCron() {
    log('🕑 Starting daily motivation script generation...');
    const startTime = Date.now();
    let generated = 0;
    let skipped    = 0;

    for (const situation of MOTIVATION_SITUATIONS) {
        for (const language of PRIORITY_LANGUAGES) {
            for (const persona of MOTIVATION_PERSONAS) {
                const lang = language.toLowerCase();
                try {
                    const count = await MotivationScript.countDocuments({
                        situation, language: lang, persona, approved: true,
                    });

                    if (count >= MIN_SCRIPTS) {
                        skipped++;
                        continue;
                    }

                    const needed = MIN_SCRIPTS - count + 4; // generate a little extra
                    log(`[${situation}][${lang}][${persona}] count=${count} → generating ${needed}`);
                    await generateAndSave(situation, lang, persona, needed);
                    generated++;

                    // Delay between calls to avoid rate limiting
                    await new Promise(r => setTimeout(r, DELAY_MS));

                } catch (err) {
                    log(`Error for ${situation}/${lang}/${persona}: ${err.message}`);
                }
            }
        }
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    log(`✅ Done — generated: ${generated}, skipped: ${skipped}, elapsed: ${elapsed}s`);
}

let task = null;

/**
 * Start the cron job (call once at server startup).
 * Schedule: 2:30 AM IST = 21:00 UTC (prev day)
 */
export function startMotivationCron() {
    if (task) return;

    // Run at 21:00 UTC = 2:30 AM IST
    task = cron.schedule('0 21 * * *', () => {
        runMotivationCron().catch(e => console.error('[MotivCron] Fatal:', e.message));
    }, { timezone: 'UTC' });

    log('✅ Motivation script cron scheduled (daily 2:30 AM IST)');
}

export function stopMotivationCron() {
    task?.stop();
    task = null;
}

/**
 * Manually trigger — useful for testing or admin panel.
 */
export { runMotivationCron };
