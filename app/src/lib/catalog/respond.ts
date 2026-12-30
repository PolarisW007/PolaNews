import type { CatalogReadResult } from './cache';
import { ifNoneMatchMatches } from './etag';

/** RFC 9111 §5.5：110 = 响应是陈旧的。 */
export const WARNING_STALE = '110 polanews "Response is stale"';

export const CATALOG_ERROR_BODY = {
  'source-unavailable': { code: 'CATALOG_SOURCE_UNAVAILABLE', error: '目录数据源暂不可用，请稍后重试' },
  'stale-too-old': { code: 'CATALOG_STALE_TOO_OLD', error: '目录缓存已过期且数据源暂不可用' },
} as const;

export const CATALOG_NOT_FOUND_BODY = { success: false, code: 'CATALOG_NOT_FOUND', error: '目录不存在' };

const NO_STORE = 'no-store';
/** 陈旧回退：可存但每次必须向源站 revalidate，让客户端能带旧表示的 ETag 发条件请求 */
const NO_CACHE = 'no-cache';

/** max-age = 剩余新鲜期（TTL − 年龄），向下取整，最小 0。 */
function cacheControlFor(ttlMs: number, ageMs = 0): string {
  const remainingSeconds = Math.max(0, Math.floor((ttlMs - ageMs) / 1000));
  return `public, max-age=${remainingSeconds}`;
}

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': NO_STORE, ...headers },
  });
}

/** 未经缓存层直接判定为不存在（例如非法 id）。 */
export function catalogNotFoundResponse(): Response {
  return json(CATALOG_NOT_FOUND_BODY, 404, { 'X-Cache': 'bypass' });
}

/**
 * 把缓存层的读取结果转换成 HTTP 响应：
 * - 200：带强 ETag、Cache-Control、X-Cache；陈旧回退额外带 Warning: 110 且 Cache-Control: no-cache，
 *   命中时 max-age 为剩余新鲜期（TTL − 年龄）。
 * - 304：请求的 If-None-Match 命中当前表示的 ETag（含列表与 `*`），空体，保留同样的 ETag / Cache-Control / X-Cache。
 * - 404：数据源返回 null，不缓存。
 * - 503：数据源不可用且无可用旧值，Cache-Control: no-store，响应体不含堆栈。
 */
export function respondCatalog(result: CatalogReadResult, ifNoneMatch: string | null): Response {
  if (result.kind === 'error') {
    return json({ success: false, ...CATALOG_ERROR_BODY[result.reason] }, 503, { 'X-Cache': 'error' });
  }

  const xCache = result.kind;
  if (result.representation === null) {
    return json(CATALOG_NOT_FOUND_BODY, 404, { 'X-Cache': xCache });
  }

  const { etag, body } = result.representation;
  const headers = new Headers({
    'X-Cache': xCache,
    ETag: etag,
    // 陈旧值已经过了新鲜期：允许保存但每次都必须 revalidate，下一次请求会再次尝试刷新
    'Cache-Control': result.kind === 'stale' ? NO_CACHE : cacheControlFor(result.ttlMs, result.kind === 'hit' ? result.ageMs : 0),
  });
  if (result.kind === 'stale') {
    headers.set('Warning', WARNING_STALE);
  }

  if (ifNoneMatchMatches(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }

  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(body, { status: 200, headers });
}
