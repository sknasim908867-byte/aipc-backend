import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CreatorExamResult from '../models/CreatorExamResult.js';
import Result from '../models/resultModel.js';
import {
  CREATOR_BRANDING_SELECT,
  normalizeCreatorBranding,
  resolveCreatorBrandingForBankOrExam,
} from '../services/creatorBrandingResolver.js';

// 1. Validate select fields include full creator identity & branding
assert.ok(CREATOR_BRANDING_SELECT.includes('channelName'));
assert.ok(CREATOR_BRANDING_SELECT.includes('avatarUrl'));
assert.ok(CREATOR_BRANDING_SELECT.includes('orgType'));
assert.ok(CREATOR_BRANDING_SELECT.includes('creatorCode'));
console.log('[PASS] CREATOR_BRANDING_SELECT contains channelName, avatarUrl, orgType, creatorCode');

// 2. Normalization of full Coaching Center / YouTuber creator doc
const id = new mongoose.Types.ObjectId();
const b1 = normalizeCreatorBranding({
  _id: id,
  name: 'Nasim Sir',
  channelName: 'AIPC Science Academy',
  creatorCode: 'aipc24',
  avatarUrl: 'https://cdn.example.com/logo.png',
  orgType: 'coaching',
  tagline: 'AIR #1 Mock Series',
  brandColor: '#1d4ed8',
  isVerified: true,
});
assert.equal(String(b1.creatorId), String(id));
assert.equal(b1.creatorCode, 'AIPC24');
assert.equal(b1.channelName, 'AIPC Science Academy');
assert.equal(b1.avatarUrl, 'https://cdn.example.com/logo.png');
assert.equal(b1.orgType, 'coaching');
assert.equal(b1.isVerified, true);
console.log('[PASS] normalizeCreatorBranding maps coaching center fields cleanly');

// 3. Invalid orgType / color fallbacks + empty guard
const b2 = normalizeCreatorBranding({
  name: 'Math Guru YT',
  orgType: 'unknown_org',
  brandColor: 'not-hex',
});
assert.equal(b2.channelName, 'Math Guru YT');
assert.equal(b2.orgType, 'educator');
assert.equal(b2.brandColor, '#0F62FE');
assert.equal(normalizeCreatorBranding({}), null);
console.log('[PASS] normalizeCreatorBranding applies safe fallbacks & rejects empty objects');

// 4. Direct populated creator resolution (no DB required when creatorId is populated)
const b3 = await resolveCreatorBrandingForBankOrExam({
  examDoc: {
    creatorId: {
      _id: id,
      channelName: 'Physics Wallah Demo',
      name: 'Teacher',
      creatorCode: 'PW01',
      avatarUrl: 'https://cdn.example.com/pw.png',
      orgType: 'youtuber',
      isVerified: true,
    },
  },
});
assert.equal(b3.channelName, 'Physics Wallah Demo');
assert.equal(b3.avatarUrl, 'https://cdn.example.com/pw.png');
assert.equal(b3.orgType, 'youtuber');
console.log('[PASS] resolveCreatorBrandingForBankOrExam resolves populated Creator');

// 5. Schema verification for CreatorExamResult & Result branding + integrity persistence
const creatorResultPaths = CreatorExamResult.schema.paths;
assert.ok(creatorResultPaths['creatorBranding.channelName']);
assert.ok(creatorResultPaths['creatorBranding.avatarUrl']);
assert.ok(creatorResultPaths['integrity.status']);
assert.ok(creatorResultPaths['integrity.violations']);

const regularResultPaths = Result.schema.paths;
assert.ok(regularResultPaths['creatorBranding.channelName']);
assert.ok(regularResultPaths['creatorBranding.avatarUrl']);
assert.ok(regularResultPaths['integrity.signals.violations']);
assert.ok(regularResultPaths['integrity.signals.autoSubmitted']);
console.log('[PASS] Mongoose schemas persist creatorBranding & proctoring integrity fields');

console.log('\nCreator Branding & Proctoring Schema Suite: ALL PASS');
