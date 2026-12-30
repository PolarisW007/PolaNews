import { vi } from 'vitest';
import {
  readCatalogCacheOptions,
  type CacheLogRecord,
  type CacheLogger,
  type CatalogCacheOptions,
} from '@/lib/catalog/cache';
import { createRepresentation, type CatalogRepresentation } from '@/lib/catalog/representation';

/** 所有时间相关用例的基准时刻（UTC），配合 vi.setSystemTime使用。 */
export const T0 = Date.UTC(2026, 0, 5, 8, 0, 0);

/** 只伪造定时器与 Date，保留 setImmediate / nextTick，保证 ioredis 的真实网络 I/O 正常进行。 */
export const FAKE_TIMER_APIS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const;

export function useFakeClock(): void {
  vi.useFakeTimers({ toFake: [...FAKE_TIMER_APIS] });
  vi.setSystemTime(T0);
}

/** 测试用默认配置：TTL 60s，max-stale 3600s，数据源超时 3s。 */
export function baseOptions(prefix: string, overrides: Partial<CatalogCacheOptions> = {}): CatalogCacheOptions {
  return {
    ...readCatalogCacheOptions({}),
    keyPrefix: prefix,
    ttlMs: 60_000,
    maxStaleMs: 3_600_000,
    sourceTimeoutMs: 3_000,
    redisTimeoutMs: 2_000,
    redisCooldownMs: 5_000,
    ...overrides,
  };
}

export function collectLogs(): { logs: CacheLogRecord[]; log: CacheLogger } {
  const logs: CacheLogRecord[] = [];
  return { logs, log: (record) => logs.push(record) };
}

export type SourceMode = 'ok' | 'fail' | 'hang' | 'fail-after';

/** 可控的数据源替身：记录调用次数，可切换成功 / 抛错 / 永不返回 / 延时后抛错。 */
export interface SourceControl {
  readonly calls: number;
  mode: SourceMode;
  /** mode = 'fail-after' 时，数据源耗时这么久之后才抛错 */
  delayMs: number;
  value: CatalogRepresentation | null;
  error: Error;
  fn: () => Promise<CatalogRepresentation | null>;
  /** resolve 于数据源被调用的那一刻 */
  invoked(): Promise<void>;
  resetCalls(): void;
}

export function createSourceControl(initial: CatalogRepresentation | null): SourceControl {
  let calls = 0;
  let notify: (() => void) | null = null;
  const control: SourceControl = {
    get calls() {
      return calls;
    },
    mode: 'ok',
    delayMs: 0,
    value: initial,
    error: new Error('database is down'),
    invoked() {
      return new Promise<void>((resolve) => {
        notify = resolve;
      });
    },
    resetCalls() {
      calls = 0;
    },
    async fn() {
      calls += 1;
      const resolve = notify;
      notify = null;
      resolve?.();
      if (control.mode === 'hang') {
        return new Promise<CatalogRepresentation | null>(() => {
          /* never settles */
        });
      }
      if (control.mode === 'fail') {
        throw control.error;
      }
      if (control.mode === 'fail-after') {
        await new Promise<void>((_, reject) => {
          setTimeout(() => reject(control.error), control.delayMs);
        });
      }
      return control.value;
    },
  };
  return control;
}

export function rep(data: unknown, meta: { version?: string; updatedAt?: string } = {}): CatalogRepresentation {
  return createRepresentation(data, meta);
}
