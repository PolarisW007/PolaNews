import { configDefaults, defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // tests/stability-*.test.ts 基于 node:test（npm run test:stability），vitest 收集不到 suite 会判失败
    exclude: [...configDefaults.exclude, 'tests/stability-*.test.ts'],
    // 测试套件依赖真实 Redis：不可用时在 globalSetup 直接失败，而不是跳过用例。
    globalSetup: ['tests/setup/require-redis.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    retry: 0,
  },
});
