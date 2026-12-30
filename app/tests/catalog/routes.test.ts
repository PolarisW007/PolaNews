import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import Redis from 'ioredis';
import { GET as listRoute } from '@/app/api/catalog/route';
import { GET as itemRoute } from '@/app/api/catalog/[id]/route';
import { CatalogCache, type CacheLogRecord, type CatalogCacheOptions } from '@/lib/catalog/cache';
import { computeStrongETag } from '@/lib/catalog/etag';
import { createSampleCatalogItems, InMemoryCatalogProvider } from '@/lib/catalog/provider';
import { configureCatalogRuntime, resetCatalogRuntime } from '@/lib/catalog/runtime';
import type { CatalogProvider } from '@/lib/catalog/types';
import { createTestClient, deleteKeysWithPrefix, uniquePrefix } from '../helpers/redis';
import { baseOptions, collectLogs, T0, useFakeClock } from '../helpers/catalog';

// 路由处理函数可以直接调用；basePath 只影响真实服务器上的 URL，这里在构造请求时带上 /polanews 前缀
const LIST_URL = 'http://localhost:3000/polanews/api/catalog';
const STRONG_ETAG = /^"[0-9a-f]{40}"$/;

const prefix = uniquePrefix();
let client: Redis;
let logs: CacheLogRecord[];
let log: ReturnType<typeof collectLogs>['log'];
let provider: InMemoryCatalogProvider;

beforeAll(async () => {
  client = createTestClient();
  await client.connect();
});

afterAll(async () => {
  resetCatalogRuntime();
  await deleteKeysWithPrefix(client, prefix);
  await client.quit();
});

beforeEach(() => {
  ({ logs, log } = collectLogs());
  useFakeClock();
});

afterEach(() => {
  vi.useRealTimers();
});

let seq = 0;

/** 每个用例独立的 key 子前缀，避免用例之间通过 Redis 里的旧条目互相影响。 */
function install(options: Partial<CatalogCacheOptions> = {}, providerOverride?: CatalogProvider) {
  provider = new InMemoryCatalogProvider(createSampleCatalogItems());
  const cache = new CatalogCache({
    options: baseOptions(`${prefix}${++seq}:`, { ttlMs: 60_000, ...options }),
    redis: () => client,
    now: () => Date.now(),
    log,
  });
  configureCatalogRuntime({ cache, provider: providerOverride ?? provider });
  return cache;
}

function list(headers: Record<string, string> = {}): Promise<Response> {
  return listRoute(new NextRequest(LIST_URL, { headers }));
}

function item(id: string, headers: Record<string, string> = {}): Promise<Response> {
  return itemRoute(new NextRequest(`${LIST_URL}/${id}`, { headers }), { params: Promise.resolve({ id }) });
}

function failingProvider(): CatalogProvider {
  const fail = async () => {
    throw new Error('database is down');
  };
  return { list: fail, getById: fail };
}

describe('目录接口 ETag / 304（路由 + 真实 Redis）', () => {
  it('A10 无 If-None-Match → 200 + 强 ETag + Cache-Control', async () => {
    install();
    const res = await list();

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    const etag = res.headers.get('ETag');
    expect(etag).toMatch(STRONG_ETAG);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(res.headers.get('X-Cache')).toBe('miss');
    expect(res.headers.get('Warning')).toBeNull();

    // ETag 优先来自 provider 的 version（列表 = 全部条目版本的摘要）
    const page = await provider.list();
    expect(etag).toBe(computeStrongETag({ version: page.version, body: '' }));

    const body = (await res.json()) as { success: boolean; data: { items: unknown[]; version: string } };
    expect(body.success).toBe(true);
    expect(body.data.items).toHaveLength(provider.size);
    expect(body.data.version).toBe(page.version);
  });

  it('A11 带 A10 的 ETag → 304 空体，同 ETag，有 Cache-Control', async () => {
    install();
    const etag = (await list()).headers.get('ETag');
    expect(etag).toMatch(STRONG_ETAG);

    const res = await list({ 'If-None-Match': etag as string });

    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(res.headers.get('ETag')).toBe(etag);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(res.headers.get('X-Cache')).toBe('hit');
    expect(res.headers.get('Warning')).toBeNull();
  });

  it('A12 错误 ETag → 200 + 当前内容', async () => {
    install();
    const current = (await list()).headers.get('ETag');
    const res = await list({ 'If-None-Match': '"0000000000000000000000000000000000000000"' });

    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).toBe(current);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    const body = await res.json();
    expect(body).toMatchObject({ success: true });
    expect(body.data.items[0].id).toBe('hongloumeng');
  });

  it('A13 数据变更后旧 ETag → 200 + 新内容，ETag 变化', async () => {
    install();
    const old = await list();
    const oldEtag = old.headers.get('ETag');
    await old.text();

    const changed = createSampleCatalogItems().map((book) =>
      book.id === 'hongloumeng' ? { ...book, title: '红楼梦（程乙本）', updatedAt: '2026-02-01T00:00:00.000Z' } : book,
    );
    provider.replaceAll(changed);
    vi.setSystemTime(T0 + 60_001);

    const res = await list({ 'If-None-Match': oldEtag as string });

    expect(res.status).toBe(200);
    const newEtag = res.headers.get('ETag');
    expect(newEtag).toMatch(STRONG_ETAG);
    expect(newEtag).not.toBe(oldEtag);
    expect(res.headers.get('X-Cache')).toBe('miss');
    const body = await res.json();
    expect(body.data.items[0].title).toBe('红楼梦（程乙本）');

    // 新 ETag 立即可用于 304
    const notModified = await list({ 'If-None-Match': newEtag as string });
    expect(notModified.status).toBe(304);
  });

  it('A14 陈旧回退状态下带旧表示的 ETag → 304 且 X-Cache: stale', async () => {
    install();
    const fresh = await list();
    const oldEtag = fresh.headers.get('ETag');
    const oldBody = await fresh.text();

    vi.setSystemTime(T0 + 60_001);
    configureCatalogRuntime({ provider: failingProvider() });

    const stale = await list();
    expect(stale.status).toBe(200);
    expect(stale.headers.get('X-Cache')).toBe('stale');
    expect(stale.headers.get('Warning')).toMatch(/^110 /);
    // 陈旧响应的 ETag 对应实际返回的旧表示
    expect(stale.headers.get('ETag')).toBe(oldEtag);
    expect(await stale.text()).toBe(oldBody);

    const notModified = await list({ 'If-None-Match': oldEtag as string });

    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe('');
    expect(notModified.headers.get('X-Cache')).toBe('stale');
    expect(notModified.headers.get('ETag')).toBe(oldEtag);
    expect(notModified.headers.get('Cache-Control')).toBe('no-store');
    expect(notModified.headers.get('Warning')).toMatch(/^110 /);
    expect(logs.filter((record) => record.event === 'catalog.cache.stale')).toHaveLength(2);
  });

  it('A15 If-None-Match 列表含当前 ETag → 304', async () => {
    install();
    const etag = (await list()).headers.get('ETag');
    const res = await list({ 'If-None-Match': `"0000000000000000000000000000000000000000", ${etag}, W/"ffffffffffffffffffffffffffffffffffffffff"` });

    expect(res.status).toBe(304);
    expect(res.headers.get('ETag')).toBe(etag);
    expect(res.headers.get('X-Cache')).toBe('hit');
  });

  it('A15 补充：If-None-Match: * 以及弱标记 W/<ETag> 也命中 304', async () => {
    install();
    const etag = (await list()).headers.get('ETag');
    expect((await list({ 'If-None-Match': '*' })).status).toBe(304);
    expect((await list({ 'If-None-Match': `W/${etag}` })).status).toBe(304);
  });

  it('详情接口：命中缓存、ETag 来自条目 version、未知 id 返回 404 且不缓存', async () => {
    install();
    const res = await item('hongloumeng');
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('miss');
    expect(res.headers.get('ETag')).toMatch(STRONG_ETAG);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    const body = await res.json();
    expect(body.data).toMatchObject({ id: 'hongloumeng', title: '红楼梦' });
    expect(body.data.chapters.length).toBe(3);
    const stored = await provider.getById('hongloumeng');
    expect(res.headers.get('ETag')).toBe(computeStrongETag({ version: stored?.version, body: '' }));

    vi.setSystemTime(T0 + 1_000);
    const hit = await item('hongloumeng');
    expect(hit.headers.get('X-Cache')).toBe('hit');
    expect(hit.headers.get('ETag')).toBe(res.headers.get('ETag'));

    const missing = await item('does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Cache-Control')).toBe('no-store');
    expect(await missing.json()).toMatchObject({ success: false, code: 'CATALOG_NOT_FOUND' });
    expect(await client.exists(`${prefix}item:does-not-exist`)).toBe(0);

    const invalid = await item('../etc/passwd');
    expect(invalid.status).toBe(404);
  });

  it('回滚开关 CATALOG_CACHE_ENABLED=false → 跳过缓存直连数据源，不读写 Redis', async () => {
    const cache = install({ enabled: false });
    const getSpy = vi.spyOn(client, 'get');
    const setSpy = vi.spyOn(client, 'set');

    const first = await list();
    const second = await list();

    expect(first.status).toBe(200);
    expect(first.headers.get('X-Cache')).toBe('bypass');
    expect(second.headers.get('X-Cache')).toBe('bypass');
    expect(first.headers.get('ETag')).toBe(second.headers.get('ETag'));
    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
    expect(await client.exists(cache.key('list'))).toBe(0);
  });
});
