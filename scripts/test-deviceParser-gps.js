/**
 * Quick sanity check: GPS fields override IP geo in buildDeviceFingerprint.
 * Run: node scripts/test-deviceParser-gps.js
 */
import { buildDeviceFingerprint } from '../utils/deviceParser.js';

function mockReq(ua = 'okhttp/4.9.0') {
  return {
    headers: { 'user-agent': ua, 'x-aipc-platform': 'expo' },
    socket: { remoteAddress: '103.21.244.0' },
  };
}

const fp = buildDeviceFingerprint(mockReq(), {
  gpsLat: 18.52043,
  gpsLng: 73.85674,
  placeName: 'FC Road, Shivajinagar, Pune',
  address: 'FC Road, Shivajinagar, Pune, Maharashtra, 411005, India',
  city: 'Pune',
  country: 'India',
  region: 'Maharashtra',
  district: 'Pune',
  networkType: '5G',
  carrier: 'JIO 4G',
  model: 'i2011',
  os: 'Android',
  osVersion: '13',
});

const checks = [
  ['gpsLat preserved', fp.gpsLat === 18.52043],
  ['gpsLng preserved', fp.gpsLng === 73.85674],
  ['placeName preserved', fp.placeName === 'FC Road, Shivajinagar, Pune'],
  ['GPS city wins over IP', fp.city === 'Pune'],
  ['GPS country wins', fp.country === 'India'],
  ['carrier stored separately', fp.isp === 'JIO 4G'],
];

let failed = 0;
for (const [label, ok] of checks) {
  if (!ok) {
    console.error('FAIL:', label, fp);
    failed += 1;
  } else {
    console.log('OK:', label);
  }
}

if (failed) process.exit(1);
console.log('\nAll deviceParser GPS checks passed.');
