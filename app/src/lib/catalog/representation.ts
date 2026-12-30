import { computeStrongETag } from './etag';

/**
 * 可被缓存并原样返回的 HTTP 表示：状态固定为 200，body 是最终输出的 JSON 字符串，
 * ETag 在构造时计算一次，之后命中、陈旧回退都复用同一个值，保证 ETag 与实际返回的字节一致。
 */
export interface CatalogRepresentation {
  status: 200;
  body: string;
  etag: string;
}

export interface RepresentationMeta {
  version?: string | null;
  updatedAt?: string | null;
}

/** 把 provider 数据包装成 `{ success, data }` 响应体并计算强 ETag。 */
export function createRepresentation(data: unknown, meta: RepresentationMeta = {}): CatalogRepresentation {
  const body = JSON.stringify({ success: true, data });
  return { status: 200, body, etag: computeStrongETag({ body, ...meta }) };
}
