import fs from 'node:fs';
import path from 'node:path';

const envPath = process.env.ENV_FILE || path.join(process.cwd(), '.env');
const groq = (process.env.GROQ_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean);
const sn = (process.env.SN_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean);
const gemini = (process.env.GEMINI_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean);

if (!groq.length && !sn.length && !gemini.length) {
  console.error('No keys in GROQ_KEYS / SN_KEYS / GEMINI_KEYS');
  process.exit(1);
}

let text = fs.readFileSync(envPath, 'utf8');
text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

function setVar(name, value) {
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, 'm');
  if (re.test(text)) text = text.replace(re, line);
  else text = `${text.trimEnd()}\n${line}\n`;
}

groq.forEach((k, i) => setVar(`GROQ_KEY_${i + 1}`, k));
if (groq[0]) setVar('GROQ_API_KEY', groq[0]);
sn.forEach((k, i) => setVar(`SAMBANOVA_KEY_${i + 1}`, k));
if (sn[0]) setVar('SAMBANOVA_API_KEY', sn[0]);
gemini.forEach((k, i) => setVar(`GEMINI_KEY_${i + 1}`, k));
if (gemini[0]) setVar('GEMINI_API_KEY', gemini[0]);

fs.writeFileSync(envPath, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
console.log(`Updated ${envPath}: GROQ x${groq.length}, SAMBANOVA x${sn.length}, GEMINI x${gemini.length}`);
