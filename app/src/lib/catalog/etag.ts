import { createHash } from 'node:crypto';

export interface ETagInput {
  /** 表示的版本标记（provider 给出），优先级最高 */
  version?: string | null;
  /** 其次用更新时间 */
  updatedAt?: string | null;
  /** 兜底：对响应体做 sha1 */
  body: string;
}

function sha1(input: string): string {
  return createHash('sha1').update(input).digest('hex');
}

/** 去掉弱校验前缀 W/，便于按 RFC 9110 的弱比较规则比较 If-None-Match。 */
function unquoteWeak(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

/**
 * 生成强 ETag（不带 W/ 前缀）。
 * 优先使用 provider 的 version，其次 updatedAt，最后对响应体做 sha1。
 * 输出形如 "<40 位十六进制>"。
 */
export function computeStrongETag({ version, updatedAt, body }: ETagInput): string {
  if (version) return `"${sha1(`version:${version}`)}"`;
  if (updatedAt) return `"${sha1(`updatedAt:${updatedAt}`)}"`;
  return `"${sha1(body)}"`;
}

export function isStrongETag(etag: string): boolean {
  return /^"[^"]*"$/.test(etag);
}

/**
 * 解析 If-None-Match：支持逗号分隔列表、弱标记（GET 使用弱比较）与 `*`。
 * 任一标记命中当前表示的 ETag 即返回 true。
 */
export function ifNoneMatchMatches(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  const current = unquoteWeak(etag);
  return header.split(',').some((raw) => {
    const tag = raw.trim();
    if (!tag) return false;
    if (tag === '*') return true;
    return unquoteWeak(tag) === current;
  });
}
