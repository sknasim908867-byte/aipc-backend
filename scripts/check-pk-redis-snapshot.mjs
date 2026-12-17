import { getPkStateRedis, isPkStateRedisReady } from '../config/pkStateRedis.js';

const roomId = process.argv[2] || 'PK-MQ1D50B3';
await new Promise((r) => setTimeout(r, 2500));
console.log('pkStateRedis ready:', isPkStateRedisReady());
const redis = getPkStateRedis();
if (!redis) {
  console.log('no client');
  process.exit(1);
}
const raw = await redis.hget(`aipc:pk:room:${roomId}`, 'data');
console.log('snapshot:', raw ? `${raw.slice(0, 160)}...` : 'MISSING');
