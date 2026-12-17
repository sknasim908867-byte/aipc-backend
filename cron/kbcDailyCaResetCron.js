import cron from 'node-cron';
import {
    finalizeDailyRanksForYmd,
    getYesterdayIstYmd,
    getIstYmd,
    sendDailyCaResetNotifications,
} from '../services/kbcDailyCaService.js';
import {
    finalizeSharedBanksForYmd,
    prewarmTodayDailyGkBank,
    prewarmTodayDailyCaBanks,
} from '../services/kbcDailySharedBankService.js';

/** @type {import('node-cron').ScheduledTask | null} */
let kbcDailyCaTask = null;

/**
 * 00:05 IST daily — finalize yesterday's CA/GK ranks + notify users of fresh quiz.
 */
export function startKbcDailyCaResetCron() {
    if (kbcDailyCaTask) return kbcDailyCaTask;

    kbcDailyCaResetCronJob().catch((err) => {
        console.warn('[KbcDailyCA] boot finalize skipped:', err?.message || err);
    });

    kbcDailyCaTask = cron.schedule(
        '5 0 * * *',
        () => {
            kbcDailyCaResetCronJob().catch((err) => {
                console.error('[KbcDailyCA] cron job error:', err?.message || err);
            });
        },
        { timezone: 'Asia/Kolkata' }
    );

    console.log('⏰ [cron] KBC Daily CA rank finalize + reset push — 00:05 IST');
    return kbcDailyCaTask;
}

async function kbcDailyCaResetCronJob() {
    const ymd = getYesterdayIstYmd();
    const fin = await finalizeDailyRanksForYmd(ymd);
    console.log(`[KbcDailyCA] Finalized ${fin.finalized} rank rows for ${ymd}`);

    const archived = await finalizeSharedBanksForYmd(ymd);
    console.log(`[KbcDailyCA] Archived ${archived.marked} shared question banks for ${ymd}`);

    try {
        await prewarmTodayDailyGkBank();
        console.log(`[KbcDailyCA] Pre-warmed Daily GK bank for ${getIstYmd()}`);
    } catch (e) {
        console.warn('[KbcDailyCA] GK prewarm failed:', e?.message || e);
    }

    try {
        const caBanks = await prewarmTodayDailyCaBanks();
        const ok = caBanks.filter((b) => b.ok).length;
        console.log(`[KbcDailyCA] Pre-warmed ${ok}/${caBanks.length} Daily CA banks for ${getIstYmd()}`);
    } catch (e) {
        console.warn('[KbcDailyCA] CA prewarm failed:', e?.message || e);
    }

    const push = await sendDailyCaResetNotifications();
    console.log(`[KbcDailyCA] Reset push sent to ${push.sent}/${push.candidates} users`);
}

export function stopKbcDailyCaResetCron() {
    if (kbcDailyCaTask) {
        kbcDailyCaTask.stop();
        kbcDailyCaTask = null;
    }
}
