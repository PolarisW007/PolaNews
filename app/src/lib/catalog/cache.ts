/**
 * 电子书目录读接口的 Redis 缓存（过期回退）。
 *
 * 行为约定：
 * - 命中且未过期：直接返回，X-Cache: hit，不调数据源。
 * - 已过期：数据源在超时内成功则写回 Redis 并返回 X-Cache: miss。
 * - 已过期且数据源失败/超时：按回退那一刻的陈旧年龄判断，≤ maxStale 时返回旧值（X-Cache: stale），
 *   不写回、不延长 TTL；超过 maxStale 返回 503。
 * - Redis 不可用：直连数据源（X-Cache: bypass），不写回；绝不向上抛未捕获异常。
 * - 日志实现自身抛错也不会让 read() reject。
 *
 * 复用 queue/redis.ts 的客户端时要注意：该客户端 maxRetriesPerRequest 为 null（BullMQ 需要），
 * Redis 断连期间命令会一直离线排队而不会 reject，所以这里对所有 Redis 操作都加了显式超时，
 * 超时即视为 Redis 不可用，并短暂熔断，避免每个请求都等待。
 */
import type { CatalogRepresentation } from './representation';

export type XCacheStatus = 'hit' | 'miss' | 'stale' | 'bypass';

export interface CatalogCacheOptions {
  /** CATALOG_CACHE_ENABLED=false 时跳过缓存（回滚开关） */
  enabled: boolean;
  /** 新鲜期，CATALOG_CACHE_TTL_SECONDS */
  ttlMs: number;
  /** 过期后允许回退旧值的最长时长，CATALOG_CACHE_MAX_STALE_SECONDS */
  maxStaleMs: number;
  /** 数据源超时，CATALOG_SOURCE_TIMEOUT_MS */
  sourceTimeoutMs: number;
  /** 单次 Redis 操作超时，CATALOG_REDIS_TIMEOUT_MS */
  redisTimeoutMs: number;
  /** Redis 失败后的熔断时长，CATALOG_REDIS_COOLDOWN_MS */
  redisCooldownMs: number;
  /** Redis key 前缀，CATALOG_CACHE_KEY_PREFIX */
  keyPrefix: string;
}

export const CATALOG_CACHE_DEFAULTS: Readonly<CatalogCacheOptions> = Object.freeze({
  enabled: true,
  ttlMs: 300_000,
  maxStaleMs: 3_600_000,
  sourceTimeoutMs: 3_000,
  redisTimeoutMs: 500,
  redisCooldownMs: 5_000,
  keyPrefix: 'polanews:catalog:v1:',
});

function readPositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return !['false', '0', 'off', 'no'].includes(value.trim().toLowerCase());
}

/** 从环境变量读取配置；非法值一律回退默认值。 */
export function readCatalogCacheOptions(env: Record<string, string | undefined> = process.env): CatalogCacheOptions {
  const d = CATALOG_CACHE_DEFAULTS;
  return {
    enabled: readBoolean(env.CATALOG_CACHE_ENABLED, d.enabled),
    ttlMs: readPositiveInt(env.CATALOG_CACHE_TTL_SECONDS, d.ttlMs / 1000) * 1000,
    maxStaleMs: readPositiveInt(env.CATALOG_CACHE_MAX_STALE_SECONDS, d.maxStaleMs / 1000) * 1000,
    sourceTimeoutMs: readPositiveInt(env.CATALOG_SOURCE_TIMEOUT_MS, d.sourceTimeoutMs),
    redisTimeoutMs: readPositiveInt(env.CATALOG_REDIS_TIMEOUT_MS, d.redisTimeoutMs),
    redisCooldownMs: readPositiveInt(env.CATALOG_REDIS_COOLDOWN_MS, d.redisCooldownMs),
    keyPrefix: env.CATALOG_CACHE_KEY_PREFIX?.trim() || d.keyPrefix,
  };
}

/** 存入 Redis 的条目。Redis 侧 TTL = ttl + maxStale，过期后由应用层按 storedAt 判定新鲜/陈旧。 */
export interface CatalogCacheEntry {
  v: 1;
  body: string;
  etag: string;
  /** 写入时刻（ms） */
  storedAt: number;
  /** 写入时生效的新鲜期（ms） */
  ttlMs: number;
  /** provider 版本标记，仅用于日志/调试，不参与 ETag */
  version?: string;
}

export type CatalogReadResult =
  | { kind: 'hit'; representation: CatalogRepresentation; ageMs: number; ttlMs: number }
  | { kind: 'miss' | 'bypass'; representation: CatalogRepresentation | null; ttlMs: number; bypassReason?: BypassReason }
  | { kind: 'stale'; representation: CatalogRepresentation; ageMs: number; staleAgeMs: number; ttlMs: number }
  | { kind: 'error'; reason: 'source-unavailable' | 'stale-too-old'; ttlMs: number };

export type BypassReason = 'disabled' | 'redis-unavailable';

/** 缓存模块需要的最小 Redis 能力，ioredis 客户端可直接传入。 */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ex: 'EX', seconds: number): Promise<unknown>;
}

export interface CacheLogRecord {
  time: string;
  level: 'warn' | 'error';
  event: string;
  key: string;
  [field: string]: unknown;
}

export type CacheLogger = (record: CacheLogRecord) => void;

/** emit() 的入参：不含 time，time 由缓存层统一补上。不用 Omit，避免索引签名吞掉具名字段。 */
export interface CacheLogDetails {
  level: 'warn' | 'error';
  event: string;
  key: string;
  [field: string]: unknown;
}

export function defaultCacheLogger(record: CacheLogRecord): void {
  const line = JSON.stringify(record);
  if (record.level === 'error') {
    console.error(line);
  } else {
    console.warn(line);
  }
}

export interface CatalogCacheDeps {
  options: CatalogCacheOptions;
  redis: () => RedisLike;
  now?: () => number;
  log?: CacheLogger;
}

export class TimeoutError extends Error {
  readonly label: string;
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new TimeoutError(label, timeoutMs));
    }, timeoutMs);
    // 两个分支都挂上处理器：超时后才落定的原 promise 不会变成未处理的 rejection。
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function describeError(err: unknown): { name: string; message: string; stack?: string } {
  if (err instanceof Error) {
    return { name: err.name, message: err.message, stack: err.stack };
  }
  return { name: 'Error', message: String(err) };
}

type ReadOutcome = { state: 'ok'; entry: CatalogCacheEntry | null } | { state: 'unavailable'; error: unknown };

function isEntry(value: unknown): value is CatalogCacheEntry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    typeof v.body === 'string' &&
    typeof v.etag === 'string' &&
    typeof v.storedAt === 'number' &&
    typeof v.ttlMs === 'number'
  );
}

export class CatalogCache {
  private readonly options: CatalogCacheOptions;
  private readonly redisFactory: () => RedisLike;
  private readonly now: () => number;
  private readonly log: CacheLogger;
  private redisDownUntil: number | null = null;

  constructor(deps: CatalogCacheDeps) {
    this.options = deps.options;
    this.redisFactory = deps.redis;
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? defaultCacheLogger;
  }

  key(name: string): string {
    return `${this.options.keyPrefix}${name}`;
  }

  /**
   * 读取一个表示。`source` 返回 null 表示"不存在"（映射为 404，不缓存）。
   * 永不 reject；所有失败都以 kind: 'error' 返回。
   */
  async read(name: string, source: () => Promise<CatalogRepresentation | null>): Promise<CatalogReadResult> {
    const key = this.key(name);
    const { ttlMs } = this.options;

    if (!this.options.enabled) {
      return this.fetchFresh(key, source, 'bypass', 'disabled');
    }
    if (this.isRedisCoolingDown()) {
      return this.fetchFresh(key, source, 'bypass', 'redis-unavailable');
    }

    const cached = await this.readEntry(key);
    if (cached.state === 'unavailable') {
      this.tripBreaker(key, cached.error);
      return this.fetchFresh(key, source, 'bypass', 'redis-unavailable');
    }
    if (cached.entry === null) {
      return this.fetchFresh(key, source, 'miss');
    }

    const entry = cached.entry;
    const ageMs = Math.max(0, this.now() - entry.storedAt);
    if (ageMs < entry.ttlMs) {
      return { kind: 'hit', representation: toRepresentation(entry), ageMs, ttlMs: entry.ttlMs };
    }

    // 已过期：尝试用数据源刷新
    try {
      const fresh = await this.callSource(source);
      if (fresh !== null) await this.writeEntry(key, fresh);
      return { kind: 'miss', representation: fresh, ttlMs };
    } catch (err) {
      // 数据源最长可能拖到超时，必须在决定回退的这一刻重新取时间计算陈旧年龄
      const ageAtFallbackMs = Math.max(0, this.now() - entry.storedAt);
      const staleAgeMs = ageAtFallbackMs - entry.ttlMs;
      if (staleAgeMs <= this.options.maxStaleMs) {
        this.emit({
          level: 'warn',
          event: 'catalog.cache.stale',
          key,
          staleAgeMs,
          maxStaleMs: this.options.maxStaleMs,
          ageMs: ageAtFallbackMs,
          sourceDurationMs: ageAtFallbackMs - ageMs,
          version: entry.version,
          error: describeError(err),
        });
        return { kind: 'stale', representation: toRepresentation(entry), ageMs: ageAtFallbackMs, staleAgeMs, ttlMs: entry.ttlMs };
      }
      this.emit({
        level: 'error',
        event: 'catalog.cache.stale_rejected',
        key,
        staleAgeMs,
        maxStaleMs: this.options.maxStaleMs,
        sourceDurationMs: ageAtFallbackMs - ageMs,
        error: describeError(err),
      });
      return { kind: 'error', reason: 'stale-too-old', ttlMs };
    }
  }

  private async fetchFresh(
    key: string,
    source: () => Promise<CatalogRepresentation | null>,
    kind: 'miss' | 'bypass',
    bypassReason?: BypassReason,
  ): Promise<CatalogReadResult> {
    const { ttlMs } = this.options;
    try {
      const fresh = await this.callSource(source);
      if (fresh !== null && kind === 'miss') await this.writeEntry(key, fresh);
      return bypassReason ? { kind, representation: fresh, ttlMs, bypassReason } : { kind, representation: fresh, ttlMs };
    } catch (err) {
      this.emit({
        level: 'error',
        event: 'catalog.cache.source_failed',
        key,
        via: kind,
        bypassReason,
        error: describeError(err),
      });
      return { kind: 'error', reason: 'source-unavailable', ttlMs };
    }
  }

  private callSource(source: () => Promise<CatalogRepresentation | null>): Promise<CatalogRepresentation | null> {
    return withTimeout(
      Promise.resolve().then(source),
      this.options.sourceTimeoutMs,
      'source',
    );
  }

  private async readEntry(key: string): Promise<ReadOutcome> {
    let raw: string | null;
    try {
      raw = await withTimeout(this.redisFactory().get(key), this.options.redisTimeoutMs, 'redis');
    } catch (err) {
      return { state: 'unavailable', error: err };
    }
    if (raw === null) return { state: 'ok', entry: null };
    // 损坏或旧格式的条目视为未命中，回源成功后会被覆盖；只有 Redis 操作本身失败才算不可用
    try {
      const parsed: unknown = JSON.parse(raw);
      return isEntry(parsed) ? { state: 'ok', entry: parsed } : { state: 'ok', entry: null };
    } catch {
      return { state: 'ok', entry: null };
    }
  }

  private async writeEntry(key: string, representation: CatalogRepresentation): Promise<boolean> {
    const entry: CatalogCacheEntry = {
      v: 1,
      body: representation.body,
      etag: representation.etag,
      storedAt: this.now(),
      ttlMs: this.options.ttlMs,
      version: representation.sourceVersion,
    };
    const seconds = Math.max(1, Math.ceil((this.options.ttlMs + this.options.maxStaleMs) / 1000));
    try {
      await withTimeout(this.redisFactory().set(key, JSON.stringify(entry), 'EX', seconds), this.options.redisTimeoutMs, 'redis');
      return true;
    } catch (err) {
      this.tripBreaker(key, err);
      return false;
    }
  }

  private isRedisCoolingDown(): boolean {
    return this.redisDownUntil !== null && this.now() < this.redisDownUntil;
  }

  private tripBreaker(key: string, err: unknown): void {
    const alreadyDown = this.isRedisCoolingDown();
    this.redisDownUntil = this.now() + this.options.redisCooldownMs;
    if (!alreadyDown) {
      this.emit({
        level: 'warn',
        event: 'catalog.cache.redis_unavailable',
        key,
        cooldownMs: this.options.redisCooldownMs,
        error: describeError(err),
      });
    }
  }

  /** 日志实现自身抛错也不能让读路径 reject，所以这里兜住。 */
  private emit(details: CacheLogDetails): void {
    try {
      const record: CacheLogRecord = { time: new Date(this.now()).toISOString(), ...details };
      this.log(record);
    } catch {
      /* ignore logger failures */
    }
  }
}

function toRepresentation(entry: CatalogCacheEntry): CatalogRepresentation {
  return { status: 200, body: entry.body, etag: entry.etag };
}
