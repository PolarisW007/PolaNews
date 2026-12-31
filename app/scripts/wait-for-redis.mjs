#!/usr/bin/env node
/**
 * 等待 Redis 就绪：循环执行 PING（等价于 `redis-cli ping`），直到 PONG 或超时后以非 0 退出。
 * 用于 CI 在 services.redis 启动后、跑测试之前显式确认；不依赖 runner 上是否安装 redis-cli。
 *
 * 环境变量：REDIS_URL（默认 redis://localhost:6379）、REDIS_WAIT_TIMEOUT_MS（默认 30000）。
 * 输出中的 REDIS_URL 会屏蔽 userinfo，密码不会进 CI 日志。
 */
import Redis from 'ioredis';
import { maskRedisUrl } from './redis-url.mjs';

const url = process.env.REDIS_URL || 'redis://localhost:6379';
const timeoutMs = Number(process.env.REDIS_WAIT_TIMEOUT_MS || 30_000);
const safeUrl = maskRedisUrl(url);

const client = new Redis(url, {
  connectTimeout: 2_000,
  // 快速失败，由下面的循环负责重试
  maxRetriesPerRequest: 1,
  retryStrategy: (times) => Math.min(times * 200, 1_000),
});
client.on('error', () => {
  /* 错误在超时后统一报告 */
});

const deadline = Date.now() + timeoutMs;
let lastError = '';
while (Date.now() < deadline) {
  try {
    const pong = await client.ping();
    if (pong === 'PONG') {
      console.log(`Redis ready at ${safeUrl}`);
      await client.quit();
      process.exit(0);
    }
    lastError = `unexpected PING reply: ${String(pong)}`;
  } catch (err) {
    // ioredis 的错误信息可能带 URL，统一过一遍屏蔽
    lastError = maskRedisUrl(err instanceof Error ? err.message : String(err));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}

console.error(`Redis not ready at ${safeUrl} within ${timeoutMs}ms${lastError ? `: ${lastError}` : ''}`);
client.disconnect();
process.exit(1);
