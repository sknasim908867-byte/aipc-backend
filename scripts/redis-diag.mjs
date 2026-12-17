import 'dotenv/config';
import { getRedisDiagnostics, isRedisReady } from '../config/redis.js';

setTimeout(() => {
  console.log(JSON.stringify({ ready: isRedisReady(), ...getRedisDiagnostics() }, null, 2));
  process.exit(isRedisReady() ? 0 : 1);
}, 2500);
