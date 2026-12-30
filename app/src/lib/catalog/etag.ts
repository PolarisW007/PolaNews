import { createHash } from 'node:crypto';

function sha1(input: string): string {
  return createHash('sha1').update(input).digest('hex');
}

/** 去掉弱校验前缀 W/，便于按 RFC 9110 的弱比较规则比较 If-None-Match。 */
function unquoteWeak(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

/**
 * 对最终序列化的响应体做 sha1，生成强 ETag（不带 W/ 前缀），输出形如 "<40 位十六进制>"。
 *
 * 强 ETag 的契约是"字节变了 ETag 必须变"，所以只认实际返回的字节；provider 的 version / updatedAt
 * 不参与 ETag（响应信封或默认值变化时字节会变而 version 不一定变），它们只作为调试信息记录。
 */
export function computeStrongETag(body: string): string {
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
