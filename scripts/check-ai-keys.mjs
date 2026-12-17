/**
 * Health check for all AI provider keys (Groq optional via --skip-groq).
 * Usage: node scripts/check-ai-keys.mjs [--skip-groq]
 */
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import path from 'path';
import { GoogleGenerativeAI } from '@google/generative-ai';
import {
  geminiDefaultModel,
  openRouterDefaultModel,
  sambaNovaDefaultModel,
} from '../config/aiConfig.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const skipGroq = process.argv.includes('--skip-groq');

function mask(key) {
  const s = String(key || '').trim();
  if (!s) return '(not set)';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function collectSlots(prefix) {
  const slots = [];
  if (process.env[`${prefix}_1`]) {
    for (let i = 1; i <= 8; i += 1) {
      slots.push([`${prefix}_${i}`, process.env[`${prefix}_${i}`]]);
    }
  } else if (process.env[prefix]) {
    slots.push([prefix, process.env[prefix]]);
    for (let i = 2; i <= 8; i += 1) {
      const k = process.env[`${prefix}_${i}`];
      if (k) slots.push([`${prefix}_${i}`, k]);
    }
  }
  const legacy = prefix.endsWith('_KEY')
    ? process.env[`${prefix.slice(0, -4)}_API_KEY`]
    : null;
  if (legacy?.trim()) slots.push([`${prefix.slice(0, -4)}_API_KEY`, legacy]);
  return slots;
}

async function testGroq(name, key) {
  const model = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply OK' }],
      max_tokens: 5,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(25000),
  });
  const body = await res.json().catch(() => ({}));
  return {
    ok: res.ok,
    status: res.status,
    detail:
      body?.choices?.[0]?.message?.content?.trim() ||
      body?.error?.message ||
      'unknown',
    model,
  };
}

async function testGemini(name, key) {
  const modelId = process.env.GEMINI_MCQ_MODEL || geminiDefaultModel;
  const genAI = new GoogleGenerativeAI(key);
  const model = genAI.getGenerativeModel({ model: modelId });
  const result = await Promise.race([
    model.generateContent('Reply with exactly: OK'),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('timeout after 25s')), 25000),
    ),
  ]);
  const text = result?.response?.text?.()?.trim() || 'empty';
  return { ok: true, status: 200, detail: text.slice(0, 80), model: modelId };
}

async function testOpenRouter(name, key) {
  const model = process.env.OPENROUTER_MCQ_MODEL || openRouterDefaultModel;
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER || 'https://aipcportal.in',
      'X-Title': process.env.OPENROUTER_X_TITLE || 'AIPC Key Check',
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply OK' }],
      max_tokens: 5,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  return {
    ok: res.ok,
    status: res.status,
    detail:
      body?.choices?.[0]?.message?.content?.trim() ||
      body?.error?.message ||
      JSON.stringify(body?.error || body).slice(0, 120),
    model,
  };
}

async function testSambaNova(name, key) {
  const model = process.env.SAMBANOVA_MCQ_MODEL || sambaNovaDefaultModel;
  const res = await fetch('https://api.sambanova.ai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply OK' }],
      max_tokens: 5,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  return {
    ok: res.ok,
    status: res.status,
    detail:
      body?.choices?.[0]?.message?.content?.trim() ||
      body?.error?.message ||
      JSON.stringify(body?.error || body).slice(0, 120),
    model,
  };
}

async function runSlot(provider, name, key, tester) {
  if (!key || !String(key).trim()) {
    console.log(`⬜ MISSING ${provider.padEnd(12)} ${name.padEnd(16)} (not set)`);
    return;
  }
  try {
    const r = await tester(name, String(key).trim());
    const flag = r.ok ? '✅ WORKING' : '❌ FAILED';
    console.log(
      `${flag}  ${provider.padEnd(12)} ${name.padEnd(16)} ${mask(key).padEnd(14)} HTTP ${r.status}  [${r.model}] ${String(r.detail).replace(/\s+/g, ' ').slice(0, 100)}`,
    );
  } catch (err) {
    console.log(
      `❌ FAILED  ${provider.padEnd(12)} ${name.padEnd(16)} ${mask(key).padEnd(14)} ERR       ${String(err.message).replace(/\s+/g, ' ').slice(0, 100)}`,
    );
  }
}

console.log('=== AIPC AI Key Health Check ===\n');

if (!skipGroq) {
  console.log('--- Groq ---');
  for (const [name, key] of collectSlots('GROQ_KEY')) {
    await runSlot('Groq', name, key, testGroq);
  }
  console.log('');
}

console.log('--- Gemini ---');
for (const [name, key] of collectSlots('GEMINI_KEY')) {
  await runSlot('Gemini', name, key, testGemini);
}
console.log('');

console.log('--- OpenRouter ---');
for (const [name, key] of collectSlots('OPENROUTER_KEY')) {
  await runSlot('OpenRouter', name, key, testOpenRouter);
}
console.log('');

console.log('--- SambaNova ---');
for (const [name, key] of collectSlots('SAMBANOVA_KEY')) {
  await runSlot('SambaNova', name, key, testSambaNova);
}
