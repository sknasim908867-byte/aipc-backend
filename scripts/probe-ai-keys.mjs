import 'dotenv/config';
import {
  geminiDefaultModel,
  openRouterDefaultModel,
  sambaNovaDefaultModel,
} from '../config/aiConfig.js';
import { collectEnvKeys, collectTextGeminiKeys } from '../services/ApiKeyRotator.js';

async function probe(name, key, url, body, extraHeaders = {}) {
  if (!key) {
    console.log(`${name}: empty`);
    return;
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    const brief = text.replace(/\s+/g, ' ').slice(0, 120);
    console.log(`${name}: HTTP ${res.status} — ${brief}`);
  } catch (err) {
    console.log(`${name}: ERROR — ${err?.message || err}`);
  }
}

const groqKeys = collectEnvKeys('GROQ_KEY');
console.log(`\n=== Groq (${groqKeys.length} unique keys) ===`);
for (let i = 0; i < groqKeys.length; i += 1) {
  await probe(
    `GROQ slot ${i + 1}`,
    groqKeys[i],
    'https://api.groq.com/openai/v1/chat/completions',
    { model: 'llama-3.1-8b-instant', messages: [{ role: 'user', content: 'OK' }], max_tokens: 3 },
  );
}

const orKeys = collectEnvKeys('OPENROUTER_KEY');
console.log(`\n=== OpenRouter (${orKeys.length} keys) ===`);
for (let i = 0; i < orKeys.length; i += 1) {
  await probe(
    `OpenRouter slot ${i + 1}`,
    orKeys[i],
    'https://openrouter.ai/api/v1/chat/completions',
    {
      model: openRouterDefaultModel,
      messages: [{ role: 'user', content: 'OK' }],
      max_tokens: 3,
    },
    {
      'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER || 'https://aipcportal.in',
      'X-Title': process.env.OPENROUTER_APP_NAME || 'AIPC',
    },
  );
}

const snKeys = collectEnvKeys('SAMBANOVA_KEY');
console.log(`\n=== SambaNova (${snKeys.length} keys) ===`);
for (let i = 0; i < snKeys.length; i += 1) {
  await probe(
    `SambaNova slot ${i + 1}`,
    snKeys[i],
    'https://api.sambanova.ai/v1/chat/completions',
    {
      model: process.env.SAMBANOVA_MCQ_MODEL || sambaNovaDefaultModel,
      messages: [{ role: 'user', content: 'OK' }],
      max_tokens: 3,
    },
  );
}

const gemKeys = collectTextGeminiKeys();
console.log(`\n=== Gemini (${gemKeys.length} keys) ===`);
for (let i = 0; i < gemKeys.length; i += 1) {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${geminiDefaultModel}:generateContent?key=${gemKeys[i]}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'Say OK' }] }] }),
        signal: AbortSignal.timeout(20000),
      },
    );
    const text = await res.text();
    console.log(`Gemini slot ${i + 1}: HTTP ${res.status} — ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
  } catch (err) {
    console.log(`Gemini slot ${i + 1}: ERROR — ${err?.message || err}`);
  }
}
