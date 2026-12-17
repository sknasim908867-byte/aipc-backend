/**
 * Warm L1+L2 spike caches from localhost after boot (no process.exit).
 */
import { SPIKE_PUBLIC_PATHS } from "../config/waterfall-cache.config.js";

const PORT = Number(process.env.PORT) || 5000;
const BASE = `http://127.0.0.1:${PORT}`;

export async function warmSpikeCaches({ passes = 2 } = {}) {
    const paths = SPIKE_PUBLIC_PATHS;
    let warmed = 0;
    for (let pass = 1; pass <= passes; pass += 1) {
        for (const path of paths) {
            try {
                const r = await fetch(`${BASE}${path}`);
                if (r.ok) warmed += 1;
            } catch (_) {}
        }
    }
    console.log(`⚡ [SPIKE WARM] Post-boot: ${warmed}/${paths.length * passes} hot-path fetches`);
    return warmed;
}
