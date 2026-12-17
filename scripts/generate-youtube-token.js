#!/usr/bin/env node
/**
 * Generate or document YOUTUBE_PO_TOKEN + YOUTUBE_VISITOR_DATA for InnerTube extraction.
 *
 * Usage (from aipc backend root):
 *   node scripts/generate-youtube-token.js              # try auto-generate, else print manual steps
 *   node scripts/generate-youtube-token.js --write      # write values into .env (backup first)
 *   node scripts/generate-youtube-token.js --manual     # skip auto-generate, show DevTools guide only
 *
 * Auto-generate requires: npm install youtube-po-token-generator --save-dev
 * Uses ~2GB RAM (jsdom). On low-memory machines use --manual or:
 *   set NODE_OPTIONS=--max-old-space-size=4096
 * Run on a residential network (home PC), not Oracle/datacenter VPS.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = join(__dirname, '..');
const ENV_PATH = join(BACKEND_ROOT, '.env');

const args = new Set(process.argv.slice(2));
const WRITE_ENV = args.has('--write');
const MANUAL_ONLY = args.has('--manual');

function printManualInstructions() {
  console.log(`
================================================================================
  Manual PO Token extraction (browser DevTools)
================================================================================

1. Open Chrome/Edge on a home network (not the Oracle VPS).
2. Go to https://www.youtube.com and play any video.
3. Open DevTools → Network tab → filter: "youtubei" or "player".
4. Find a POST to:
     https://www.youtube.com/youtubei/v1/player
   or click a video and look for InnerTube requests.

5. In Request Payload (JSON), copy:
   - context.client.visitorData  →  YOUTUBE_VISITOR_DATA
   - serviceIntegrityDimensions.poToken  →  YOUTUBE_PO_TOKEN
     (if poToken is missing, use the generator below on your PC)

6. Add to aipc backend/.env (then pm2 reload on server):

   YOUTUBE_PO_TOKEN=<poToken value>
   YOUTUBE_VISITOR_DATA=<visitorData value>

   Optional residential proxy (recommended on Oracle Cloud):
   YOUTUBE_PROXY_URL=http://user:pass@host:port

7. Reload backend:
   pm2 reload aipc-backend --update-env

Notes:
  - Tokens expire; re-run this script or refresh from DevTools when extraction fails.
  - Keep youtubei.js updated: npm update youtubei.js
  - Auto-generate on PC: npm install youtube-po-token-generator --save-dev
    node scripts/generate-youtube-token.js --write
================================================================================
`);
}

/**
 * @param {string} key
 * @param {string} value
 */
function upsertEnvLine(key, value) {
  const line = `${key}=${value}`;
  if (!existsSync(ENV_PATH)) {
    writeFileSync(ENV_PATH, `${line}\n`, 'utf8');
    return;
  }

  const raw = readFileSync(ENV_PATH, 'utf8');
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(raw)) {
    writeFileSync(ENV_PATH, raw.replace(re, line), 'utf8');
  } else {
    const suffix = raw.endsWith('\n') ? '' : '\n';
    writeFileSync(ENV_PATH, `${raw}${suffix}\n# YouTube InnerTube (PO token)\n${line}\n`, 'utf8');
  }
}

/**
 * @returns {Promise<{ visitorData: string, poToken: string }|null>}
 */
async function tryAutoGenerate() {
  try {
    const mod = await import('youtube-po-token-generator');
    const generate = typeof mod.generate === 'function'
      ? mod.generate
      : mod.default?.generate;
    if (typeof generate !== 'function') {
      throw new Error('youtube-po-token-generator: generate() export not found');
    }
    const result = await Promise.race([
      generate(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Generator timed out after 90s')), 90_000);
      }),
    ]);
    const visitorData = result?.visitorData || result?.visitor_data;
    const poToken = result?.poToken || result?.po_token;
    if (!visitorData || !poToken) {
      throw new Error('Generator returned incomplete payload');
    }
    return { visitorData, poToken };
  } catch (err) {
    if (MANUAL_ONLY) return null;
    let msg = err?.message || String(err);
    if (/heap|memory|OOM/i.test(msg)) {
      msg += ' — try: set NODE_OPTIONS=--max-old-space-size=4096 or use --manual DevTools steps';
    }
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      msg = 'Package not installed. Run: npm install youtube-po-token-generator --save-dev';
    }
    console.warn('[generate-youtube-token] Auto-generate unavailable:', msg);
    return null;
  }
}

async function main() {
  if (args.has('--help') || args.has('-h')) {
    printManualInstructions();
    return;
  }

  if (!MANUAL_ONLY) {
    console.log('[generate-youtube-token] Trying youtube-po-token-generator…');
    const pair = await tryAutoGenerate();
    if (pair) {
      console.log('\n✅ Generated PO token pair (do not commit these values):\n');
      console.log(`YOUTUBE_VISITOR_DATA=${pair.visitorData}`);
      console.log(`YOUTUBE_PO_TOKEN=${pair.poToken}`);
      console.log('');

      if (WRITE_ENV) {
        upsertEnvLine('YOUTUBE_VISITOR_DATA', pair.visitorData);
        upsertEnvLine('YOUTUBE_PO_TOKEN', pair.poToken);
        console.log(`✅ Wrote to ${ENV_PATH}`);
        console.log('   Deploy .env to server and run: pm2 reload aipc-backend --update-env');
      } else {
        console.log('Tip: re-run with --write to append/update your local .env file.');
      }
      return;
    }
  }

  printManualInstructions();
}

main().catch((err) => {
  console.error('[generate-youtube-token] Fatal:', err?.message || err);
  process.exit(1);
});
