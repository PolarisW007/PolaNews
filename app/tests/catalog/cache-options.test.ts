import { describe, expect, it } from 'vitest';
import { CATALOG_CACHE_DEFAULTS, readCatalogCacheOptions } from '@/lib/catalog/cache';

describe('目录缓存配置读取', () => {
  it('owner 决定的默认值：TTL 300s、max-stale 3600s、数据源超时 3s、默认开启', () => {
    const options = readCatalogCacheOptions({});
    expect(options).toEqual(CATALOG_CACHE_DEFAULTS);
    expect(options.ttlMs).toBe(300_000);
    expect(options.maxStaleMs).toBe(3_600_000);
    expect(options.sourceTimeoutMs).toBe(3_000);
    expect(options.enabled).toBe(true);
    expect(options.keyPrefix).toBe('polanews:catalog:v1:');
  });

  it('环境变量可覆盖', () => {
    const options = readCatalogCacheOptions({
      CATALOG_CACHE_ENABLED: 'false',
      CATALOG_CACHE_TTL_SECONDS: '60',
      CATALOG_CACHE_MAX_STALE_SECONDS: '120',
      CATALOG_SOURCE_TIMEOUT_MS: '1500',
      CATALOG_REDIS_TIMEOUT_MS: '250',
      CATALOG_REDIS_COOLDOWN_MS: '1000',
      CATALOG_CACHE_KEY_PREFIX: 'other:',
    });
    expect(options).toEqual({
      enabled: false,
      ttlMs: 60_000,
      maxStaleMs: 120_000,
      sourceTimeoutMs: 1_500,
      redisTimeoutMs: 250,
      redisCooldownMs: 1_000,
      keyPrefix: 'other:',
    });
  });

  it('CATALOG_CACHE_ENABLED 的假值写法', () => {
    for (const value of ['false', '0', 'off', 'no', 'FALSE']) {
      expect(readCatalogCacheOptions({ CATALOG_CACHE_ENABLED: value }).enabled).toBe(false);
    }
    for (const value of ['true', '1', 'on', 'yes', '']) {
      expect(readCatalogCacheOptions({ CATALOG_CACHE_ENABLED: value }).enabled).toBe(true);
    }
  });

  it('非法或非正数值回退默认值', () => {
    const options = readCatalogCacheOptions({
      CATALOG_CACHE_TTL_SECONDS: 'abc',
      CATALOG_CACHE_MAX_STALE_SECONDS: '-5',
      CATALOG_SOURCE_TIMEOUT_MS: '0',
      CATALOG_REDIS_TIMEOUT_MS: ' ',
      CATALOG_CACHE_KEY_PREFIX: '   ',
    });
    expect(options).toEqual(CATALOG_CACHE_DEFAULTS);
  });

  it('未传 env 时读取 process.env', () => {
    const previous = process.env.CATALOG_CACHE_TTL_SECONDS;
    process.env.CATALOG_CACHE_TTL_SECONDS = '45';
    try {
      expect(readCatalogCacheOptions().ttlMs).toBe(45_000);
    } finally {
      if (previous === undefined) delete process.env.CATALOG_CACHE_TTL_SECONDS;
      else process.env.CATALOG_CACHE_TTL_SECONDS = previous;
    }
  });
});
