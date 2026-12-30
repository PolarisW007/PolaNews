import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';
import { CatalogCache, type CacheLogRecord, type CatalogCacheEntry, type CatalogCacheOptions } from '@/lib/catalog/cache';
import { respondCatalog } from '@/lib/catalog/respond';
import type { CatalogRepresentation } from '@/lib/catalog/representation';
import {
  createTcpProxy,
  createTestClient,
  deleteKeysWithPrefix,
  getClosedPort,
  parseRedisUrl,
  REDIS_URL,
  uniquePrefix,
} from '../helpers/redis';
import { baseOptions, collectLogs, createSourceControl, rep, T0, useFakeClock } from '../helpers/catalog';

const prefix = uniquePrefix();
let client: Redis;
let logs: CacheLogRecord[];
let log: ReturnType<typeof collectLogs>['log'];
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeAll(async () => {
  process.on('unhandledRejection', onUnhandled);
  client = createTestClient();
  await client.connect();
});

afterAll(async () => {
  process.off('unhandledRejection', onUnhandled);
  await deleteKeysWithPrefix(client, prefix);
  await client.quit();
  // 缓存模块在任何路径下都不能留下未处理的 rejection
  expect(unhandled).toEqual([]);
});

beforeEach(() => {
  ({ logs, log } = collectLogs());
  useFakeClock();
});

afterEach(() => {
  vi.useRealTimers();
});

function newCache(overrides: Partial<CatalogCacheOptions> = {}, redis: Redis | import('ioredis').Redis = client) {
  return new CatalogCache({ options: baseOptions(prefix, overrides), redis: () => redis, now: () => Date.now(), log });
}

/** 假时钟下 Redis 操作的超时也是假定时器：边推进时间边等待结果。 */
async function settleWith<T>(promise: Promise<T>, advanceMs: number): Promise<T> {
  await vi.advanceTimersByTimeAsync(advanceMs);
  return promise;
}

async function readStored(cache: CatalogCache, name: string): Promise<CatalogCacheEntry> {
  const raw = await client.get(cache.key(name));
  if (raw === null) throw new Error(`entry ${name} not stored`);
  return JSON.parse(raw) as CatalogCacheEntry;
}

const REP_A: CatalogRepresentation = rep({ items: [{ id: 'a', title: '第一版' }] }, { version: 'v1' });
const REP_B: CatalogRepresentation = rep({ items: [{ id: 'a', title: '第二版' }, { id: 'b', title: '新增' }] }, { version: 'v2' });

describe('目录缓存回退（真实 Redis）', () => {
  it('A4 命中未过期 → 直接返回缓存值，数据源未被调用', async () => {
    const name = 'a4';
    const cache = newCache();
    const source = createSourceControl(REP_A);
    const first = await cache.read(name, source.fn);
    expect(first.kind).toBe('miss');

    source.resetCalls();
    vi.setSystemTime(T0 + 59_000);
    const hit = await cache.read(name, source.fn);

    expect(hit.kind).toBe('hit');
    if (hit.kind !== 'hit') throw new Error('unreachable');
    expect(source.calls).toBe(0);
    expect(hit.representation.body).toBe(REP_A.body);
    expect(hit.representation.etag).toBe(REP_A.etag);
    expect(hit.ttlMs).toBe(60_000);

    const res = respondCatalog(hit, null);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('hit');
    expect(res.headers.get('ETag')).toBe(REP_A.etag);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(res.headers.get('Warning')).toBeNull();
    expect(await res.text()).toBe(REP_A.body);
  });

  it('A5 过期 + 数据源正常 → 新内容、写回 Redis、X-Cache: miss', async () => {
    const name = 'a5';
    const cache = newCache();
    const source = createSourceControl(REP_A);
    await cache.read(name, source.fn);

    source.value = REP_B;
    source.resetCalls();
    vi.setSystemTime(T0 + 60_001);
    const result = await cache.read(name, source.fn);

    expect(result.kind).toBe('miss');
    if (result.kind !== 'miss') throw new Error('unreachable');
    expect(source.calls).toBe(1);
    expect(result.representation?.body).toBe(REP_B.body);

    const stored = await readStored(cache, name);
    expect(stored.body).toBe(REP_B.body);
    expect(stored.etag).toBe(REP_B.etag);
    expect(stored.storedAt).toBe(T0 + 60_001);
    // Redis 侧 TTL = TTL + max-stale，让旧值能活到回退窗口结束
    const ttl = await client.ttl(cache.key(name));
    expect(ttl).toBeGreaterThan(3_600);
    expect(ttl).toBeLessThanOrEqual(3_600 + 60);

    const res = respondCatalog(result, null);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('miss');
    expect(res.headers.get('ETag')).toBe(REP_B.etag);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');

    // 之后的请求命中新值，且不再调数据源
    const hit = await cache.read(name, source.fn);
    expect(hit.kind).toBe('hit');
    expect(source.calls).toBe(1);
  });

  it('A6 过期 + 数据源超时 + 陈旧年龄 ≤ max-stale → 200 旧值 + X-Cache: stale + Warning: 110，耗时 ≤ 超时 + 50ms，日志 1 条', async () => {
    const name = 'a6';
    const cache = newCache({ sourceTimeoutMs: 3_000 });
    const source = createSourceControl(REP_A);
    await cache.read(name, source.fn);
    source.resetCalls();

    vi.setSystemTime(T0 + 60_001);
    source.mode = 'hang';
    const invoked = source.invoked();
    const pending = cache.read(name, source.fn);
    await invoked;
    const startedAt = Date.now();
    const realStartedAt = performance.now();
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pending;

    // 假时钟推进到超时点即返回；真实耗时远小于 3s，说明没有 sleep
    expect(Date.now() - startedAt).toBe(3_000);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(3_000 + 50);
    expect(performance.now() - realStartedAt).toBeLessThan(3_000);
    expect(result.kind).toBe('stale');
    if (result.kind !== 'stale') throw new Error('unreachable');
    expect(result.representation.body).toBe(REP_A.body);
    expect(result.representation.etag).toBe(REP_A.etag);
    expect(result.staleAgeMs).toBe(1);
    expect(source.calls).toBe(1);

    const res = respondCatalog(result, null);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('stale');
    expect(res.headers.get('Warning')).toMatch(/^110 /);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('ETag')).toBe(REP_A.etag);
    expect(await res.text()).toBe(REP_A.body);

    // 结构化 JSON 日志恰好 1 条
    const staleLogs = logs.filter((record) => record.event === 'catalog.cache.stale');
    expect(staleLogs).toHaveLength(1);
    expect(staleLogs[0].level).toBe('warn');
    expect(staleLogs[0].key).toBe(cache.key(name));
    expect(staleLogs[0].staleAgeMs).toBe(1);
    expect(staleLogs[0].maxStaleMs).toBe(3_600_000);
    expect(staleLogs[0].error).toMatchObject({ name: 'TimeoutError', message: 'source timed out after 3000ms' });
    expect(JSON.parse(JSON.stringify(staleLogs[0])).time).toBe(new Date(T0 + 60_001 + 3_000).toISOString());

    // 陈旧路径不写回、不延长 TTL
    const stored = await readStored(cache, name);
    expect(stored.storedAt).toBe(T0);
    expect(stored.body).toBe(REP_A.body);
  });

  it('A6 过期 + 数据源抛错 + 陈旧年龄 ≤ max-stale → 同样回退旧值', async () => {
    const name = 'a6b';
    const cache = newCache();
    const source = createSourceControl(REP_A);
    await cache.read(name, source.fn);

    vi.setSystemTime(T0 + 60_001);
    source.mode = 'fail';
    const result = await cache.read(name, source.fn);

    expect(result.kind).toBe('stale');
    const res = respondCatalog(result, null);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('stale');
    expect(res.headers.get('Warning')).toMatch(/^110 /);
    expect(logs.filter((record) => record.event === 'catalog.cache.stale')).toHaveLength(1);
    expect(logs[0].error).toMatchObject({ message: 'database is down' });
  });

  it('A7 陈旧年龄 > max-stale → 503，Cache-Control: no-store，无 stale 头', async () => {
    const name = 'a7';
    const cache = newCache({ ttlMs: 60_000, maxStaleMs: 600_000 });
    const source = createSourceControl(REP_A);
    await cache.read(name, source.fn);

    // Redis 侧 key 还在（TTL = 660s 真实秒），但应用时钟已超过 max-stale 窗口
    vi.setSystemTime(T0 + 60_000 + 600_000 + 1_000);
    source.mode = 'fail';
    const result = await cache.read(name, source.fn);

    expect(result).toMatchObject({ kind: 'error', reason: 'stale-too-old' });
    const res = respondCatalog(result, null);
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Cache')).toBe('error');
    expect(res.headers.get('Warning')).toBeNull();
    expect(res.headers.get('ETag')).toBeNull();
    const body = await res.text();
    expect(body).not.toContain(REP_A.body);
    expect(body).not.toMatch(/stack|at /);
    expect(JSON.parse(body)).toMatchObject({ success: false, code: 'CATALOG_STALE_TOO_OLD' });
    expect(logs.filter((record) => record.event === 'catalog.cache.stale')).toHaveLength(0);
    expect(logs.map((record) => record.event)).toEqual(['catalog.cache.stale_rejected']);
  });

  it('A8 Redis 连接拒绝 → 直连数据源：成功 200 X-Cache: bypass / 失败 503', async () => {
    const name = 'a8';
    const port = await getClosedPort();
    // 与 queue/redis.ts 相同的选项：maxRetriesPerRequest: null，命令断连时会一直排队而不是 reject
    const refused = new Redis(`redis://127.0.0.1:${port}`, { lazyConnect: true, maxRetriesPerRequest: null });
    refused.on('error', () => {
      /* 预期中的连接错误 */
    });
    const getSpy = vi.spyOn(refused, 'get');
    const cache = newCache({ redisTimeoutMs: 200, redisCooldownMs: 1_000 }, refused);
    const source = createSourceControl(REP_A);

    const ok = await settleWith(cache.read(name, source.fn), 200);
    expect(ok).toMatchObject({ kind: 'bypass', bypassReason: 'redis-unavailable' });
    if (ok.kind !== 'bypass') throw new Error('unreachable');
    expect(source.calls).toBe(1);
    expect(ok.representation?.body).toBe(REP_A.body);
    const okRes = respondCatalog(ok, null);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('X-Cache')).toBe('bypass');
    expect(okRes.headers.get('ETag')).toBe(REP_A.etag);
    expect(okRes.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(logs.map((record) => record.event)).toEqual(['catalog.cache.redis_unavailable']);

    source.mode = 'fail';
    const bad = await cache.read(name, source.fn);
    expect(bad).toMatchObject({ kind: 'error', reason: 'source-unavailable' });
    const badRes = respondCatalog(bad, null);
    expect(badRes.status).toBe(503);
    expect(badRes.headers.get('X-Cache')).toBe('error');
    expect(badRes.headers.get('Cache-Control')).toBe('no-store');
    const badBody = await badRes.text();
    expect(badBody).not.toMatch(/stack|database is down|at /);
    expect(JSON.parse(badBody)).toMatchObject({ success: false, code: 'CATALOG_SOURCE_UNAVAILABLE' });

    // 熔断：冷却期内的请求不再等待 Redis（时钟未前进，仍只有第 1 次的 GET）
    expect(getSpy).toHaveBeenCalledTimes(1);
    vi.setSystemTime(T0 + 2_000);
    const probe = await settleWith(cache.read(name, source.fn), 200);
    expect(probe.kind).toBe('error');
    expect(getSpy).toHaveBeenCalledTimes(2);
    // 每个熔断窗口只记一条 Redis 不可用日志（两次探测 → 两条）
    expect(logs.filter((record) => record.event === 'catalog.cache.redis_unavailable')).toHaveLength(2);

    refused.disconnect();
  });

  it('A9 Redis 恢复后 → 自动回到 A5 路径（过期 → 数据源 → 写回 → miss → hit），无人工干预', async () => {
    const name = 'a9';
    vi.useRealTimers();
    const target = parseRedisUrl(REDIS_URL);
    const proxy = createTcpProxy(target);
    const port = await getClosedPort();
    const throughProxy = new Redis({
      host: '127.0.0.1',
      port,
      lazyConnect: true,
      maxRetriesPerRequest: null,
      username: target.username,
      password: target.password,
      db: target.db,
    });
    throughProxy.on('error', () => {
      /* 宕机期间的连接错误是预期内的 */
    });
    let offset = 0;
    const cache = new CatalogCache({
      options: baseOptions(`${prefix}a9:`, { redisTimeoutMs: 300, redisCooldownMs: 300 }),
      redis: () => throughProxy,
      now: () => Date.now() + offset,
      log,
    });
    const source = createSourceControl(REP_A);

    // 阶段 0：Redis 正常
    await proxy.listen(port);
    expect((await cache.read(name, source.fn)).kind).toBe('miss');
    expect((await cache.read(name, source.fn)).kind).toBe('hit');
    expect(throughProxy.status).toBe('ready');

    // 阶段 1：Redis 宕机（代理停止监听，连接被拒），缓存已过期
    await proxy.close();
    offset += 60_001;
    source.value = REP_B;
    source.resetCalls();
    const duringOutage = await cache.read(name, source.fn);
    expect(duringOutage).toMatchObject({ kind: 'bypass', bypassReason: 'redis-unavailable' });
    expect(source.calls).toBe(1);
    expect(['connecting', 'reconnecting', 'close']).toContain(throughProxy.status);

    // 阶段 2：Redis 在同一地址恢复，同一个客户端、同一个缓存实例、没有任何人工操作
    await proxy.listen(port);
    await vi.waitFor(() => expect(throughProxy.status).toBe('ready'), { timeout: 10_000, interval: 50 });

    let recovered: Awaited<ReturnType<typeof cache.read>> | undefined;
    await vi.waitFor(
      async () => {
        recovered = await cache.read(name, source.fn);
        expect(recovered.kind).toBe('miss');
      },
      { timeout: 5_000, interval: 100 },
    );
    if (recovered?.kind !== 'miss') throw new Error('unreachable');
    expect(recovered.representation?.body).toBe(REP_B.body);

    const raw = await throughProxy.get(cache.key(name));
    expect(raw).not.toBeNull();
    const stored = JSON.parse(raw as string) as CatalogCacheEntry;
    expect(stored.body).toBe(REP_B.body);
    expect(stored.storedAt).toBeGreaterThanOrEqual(Date.now() + offset - 5_000);

    const hit = await cache.read(name, source.fn);
    expect(hit.kind).toBe('hit');
    expect(logs.some((record) => record.event === 'catalog.cache.redis_unavailable')).toBe(true);

    throughProxy.disconnect();
    await proxy.close();
  });

  it('补充：损坏的缓存条目视为未命中并回源覆盖，不算 Redis 不可用', async () => {
    const name = 'corrupt';
    const cache = newCache();
    const source = createSourceControl(REP_B);
    await client.set(cache.key(name), 'not-json', 'EX', 60);

    const result = await cache.read(name, source.fn);

    expect(result.kind).toBe('miss');
    expect(source.calls).toBe(1);
    expect((await readStored(cache, name)).body).toBe(REP_B.body);
    expect(logs).toEqual([]);
  });
});
