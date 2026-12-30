import { runCreatorAutomationTick } from '../services/creatorAutomationService.js';
import { evaluateAllDueSettlements } from '../services/creatorMilestoneService.js';

let _timer = null;
let _running = false;
let _lastSettlementSweepAt = 0;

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
            // Sweep matured 30-day verified teacher earnings every 15 minutes
            if (Date.now() - _lastSettlementSweepAt >= 15 * 60 * 1000) {
                _lastSettlementSweepAt = Date.now();
                const sweep = await evaluateAllDueSettlements().catch(() => null);
                if (sweep?.totalReleased > 0) {
                    console.log('💰 [TeacherSettlementCron] released:', sweep);
                }
            }
        } catch (err) {
            console.warn('⚠️ [CreatorAutomationCron] error:', err?.message || err);
        } finally {
            _running = false;
        }
    }, 60_000);
    if (typeof _timer.unref === 'function') _timer.unref();
    console.log('🤖 [cron] Teacher Automation & 30-Day Settlement Engine scheduled.');
}

export function stopCreatorAutomationCron() {
    if (_timer) {
        clearInterval(_timer);
        _timer = null;
    }
}
