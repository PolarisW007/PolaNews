import { getRedis } from '@/lib/queue/redis';
import { createRepresentation } from './representation';
import { CatalogCache, readCatalogCacheOptions } from './cache';
import { InMemoryCatalogProvider } from './provider';
import { catalogNotFoundResponse, respondCatalog } from './respond';
import type { CatalogProvider } from './types';

export const CATALOG_LIST_CACHE_NAME = 'list';
const CATALOG_ITEM_CACHE_PREFIX = 'item:';
/** 目录 id 允许的字符集，避免把任意路径片段当作缓存 key。 */
export const CATALOG_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface CatalogRuntime {
  cache: CatalogCache;
  provider: CatalogProvider;
}

let runtime: CatalogRuntime | null = null;

/** 进程内单例：缓存与数据源的装配位置。默认复用 queue/redis.ts 的客户端与内存样例数据。 */
export function getCatalogRuntime(): CatalogRuntime {
  if (!runtime) {
    runtime = {
      cache: new CatalogCache({ options: readCatalogCacheOptions(), redis: () => getRedis() }),
      provider: new InMemoryCatalogProvider(),
    };
  }
  return runtime;
}

/** 替换运行时依赖：接入数据库 provider 或在测试中注入独立的缓存实例。 */
export function configureCatalogRuntime(overrides: Partial<CatalogRuntime>): CatalogRuntime {
  runtime = { ...getCatalogRuntime(), ...overrides };
  return runtime;
}

export function resetCatalogRuntime(): void {
  runtime = null;
}

/** GET /api/catalog */
export async function listCatalog(req: Request): Promise<Response> {
  const { cache, provider } = getCatalogRuntime();
  const result = await cache.read(CATALOG_LIST_CACHE_NAME, async () => {
    const page = await provider.list();
    return createRepresentation(page, { version: page.version, updatedAt: page.updatedAt });
  });
  return respondCatalog(result, req.headers.get('if-none-match'));
}

/** GET /api/catalog/[id] */
export async function getCatalogItem(req: Request, id: string): Promise<Response> {
  if (!CATALOG_ID_PATTERN.test(id)) {
    return catalogNotFoundResponse();
  }
  const { cache, provider } = getCatalogRuntime();
  const result = await cache.read(`${CATALOG_ITEM_CACHE_PREFIX}${id}`, async () => {
    const item = await provider.getById(id);
    return item ? createRepresentation(item, { version: item.version, updatedAt: item.updatedAt }) : null;
  });
  return respondCatalog(result, req.headers.get('if-none-match'));
}
