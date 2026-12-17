import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dir = path.dirname(fileURLToPath(import.meta.url));
const envPath = process.env.ENV_FILE || path.join(__dir, '..', '.env');
const vars = {
  EMBEDDING_DISABLE: '1',
  EMBEDDING_MODEL: 'gemini-embedding-001',
  MCQ_INTER_BATCH_DELAY_MS: '0',
  MCQ_GENERATION_BATCH_SIZE: '12',
  MCQ_PARALLEL_BATCHES: '4',
  MCQ_SKIP_CRITIC: '1',
};
let text = fs.readFileSync(envPath, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
for (const [name, value] of Object.entries(vars)) {
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, 'm');
  text = re.test(text) ? text.replace(re, line) : `${text.trimEnd()}\n${line}\n`;
}
fs.writeFileSync(envPath, text.endsWith('\n') ? text : `${text}\n`);
console.log('Set fast MCQ env:', Object.keys(vars).join(', '));
