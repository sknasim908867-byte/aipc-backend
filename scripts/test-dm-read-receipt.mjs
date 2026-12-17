#!/usr/bin/env node
/**
 * Smoke test: markThreadRead emits dm:read to the message sender via /social-messages socket.
 * Run on VPS after deploy:
 *   node scripts/test-dm-read-receipt.mjs
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { io } from 'socket.io-client';
import Message from '../models/Message.js';
import { getSocialMessagingNamespace } from '../socket/socialMessagingSocket.js';

const BASE = process.env.SMOKE_BASE_URL || 'http://127.0.0.1:5000';
const JWT_SECRET = process.env.JWT_SECRET;
const TIMEOUT_MS = 12_000;

function signToken(userId) {
  return jwt.sign({ _id: String(userId), id: String(userId) }, JWT_SECRET, { expiresIn: '1h' });
}

function waitForEvent(socket, event, predicate, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timeout waiting for ${event}`));
    }, timeoutMs);

    function handler(payload) {
      try {
        if (predicate && !predicate(payload)) return;
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(payload);
      } catch (err) {
        clearTimeout(timer);
        socket.off(event, handler);
        reject(err);
      }
    }

    socket.on(event, handler);
  });
}

async function main() {
  if (!JWT_SECRET) {
    console.error('FAIL: JWT_SECRET missing');
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGO_URI);

  const pair = await Message.findOne({
    status: { $in: ['sent', 'delivered'] },
  })
    .sort({ timestamp: -1 })
    .select('sender receiver')
    .lean();

  if (!pair) {
    console.log('SKIP: no unread DM pair in DB — markThreadRead emit code deployed; manual app test needed.');
    await mongoose.disconnect();
    process.exit(0);
  }

  const senderId = String(pair.sender);
  const receiverId = String(pair.receiver);
  const senderToken = signToken(senderId);
  const receiverToken = signToken(receiverId);

  const ns = getSocialMessagingNamespace();
  const socketUrl = `${BASE.replace(/\/$/, '')}${ns}`;

  const senderSocket = io(socketUrl, {
    transports: ['websocket'],
    auth: { token: senderToken },
  });

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('sender socket connect timeout')), TIMEOUT_MS);
    senderSocket.on('connect', () => { clearTimeout(t); resolve(); });
    senderSocket.on('connect_error', (e) => { clearTimeout(t); reject(e); });
  });

  const readPromise = waitForEvent(
    senderSocket,
    'dm:read',
    (p) => String(p?.readerId) === receiverId,
  );

  const res = await fetch(`${BASE}/api/v1/social/messages/${senderId}/read`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${receiverToken}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('FAIL: markThreadRead HTTP', res.status, body);
    senderSocket.disconnect();
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log('markThreadRead HTTP:', res.status, 'updated:', body.updated);

  if (Number(body.updated || 0) === 0) {
    console.log('WARN: no messages updated — trying anyway (may already be seen)');
  }

  try {
    const payload = await readPromise;
    console.log('dm:read received:', JSON.stringify(payload));
    console.log('\n✅ DM READ RECEIPT SOCKET PASS');
    senderSocket.disconnect();
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error('FAIL:', err.message);
    senderSocket.disconnect();
    await mongoose.disconnect();
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('FAIL:', err?.message || err);
  process.exit(1);
});
