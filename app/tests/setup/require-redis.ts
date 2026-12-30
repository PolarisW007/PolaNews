import Redis from 'ioredis';
import { maskRedisUrl } from '../../scripts/redis-url.mjs';
import { REDIS_URL } from '../helpers/redis';

/**
 * vitest globalSetup：整套测试依赖真实 Redis（CI 用 services.redis，本地用 docker）。
 * 连不上时直接抛错让整次运行失败，绝不把依赖 Redis 的用例降级为 skip。
 */
export default async function setup(): Promise<void> {
  let lastError = '';
  const client = new Redis(REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 5_000,
    maxRetriesPerRequest: 1,
  });
  client.on('error', (err: Error) => {
    lastError = maskRedisUrl(err.message);
  });
  try {
    await client.connect();
    const pong = await client.ping();
    if (pong !== 'PONG') {
      throw new Error(`unexpected PING reply: ${String(pong)}`);
    }
    const info = await client.info('server');
    const version = /redis_version:(\S+)/.exec(info)?.[1] ?? 'unknown';
    console.log(`[vitest] Redis ready at ${maskRedisUrl(REDIS_URL)} (server ${version})`);
  } catch (err) {
    const message = lastError || (err instanceof Error ? maskRedisUrl(err.message) : String(err));
    throw new Error(
      [
        `Redis is required to run the test suite but is not reachable at ${maskRedisUrl(REDIS_URL)}: ${message}`,
        'Start one with the same image as CI, e.g.:',
        '  docker run -d --name polanews-redis-test -p 6379:6379 redis:7-alpine',
        'or point REDIS_URL at a running instance.',
      ].join('\n'),
    );
  } finally {
    client.disconnect();
  }
}
