import { runCreatorAutomationTick } from '../services/creatorAutomationService.js';

let _timer = null;
let _running = false;

export function startCreatorAutomationCron() {
    if (_timer) return;
    _timer = setInterval(async () => {
        if (_running) return;
        _running = true;
        try {
            const res = await runCreatorAutomationTick();
            const total = Object.values(res || {}).reduce((s, n) => s + Number(n || 0), 0);
            if (total > 0) {
                console.log('🤖 [CreatorAutomationCron] tick:', res);
            }
        } catch (err) {
            console.warn('⚠️ [CreatorAutomationCron] error:', err?.message || err);
        } finally {
            _running = false;
        }
    }, 60_000);
    if (typeof _timer.unref === 'function') _timer.unref();
    console.log('🤖 [cron] Creator Automation Engine scheduled (every 60s).');
}

export function stopCreatorAutomationCron() {
    if (_timer) {
        clearInterval(_timer);
        _timer = null;
    }
}
