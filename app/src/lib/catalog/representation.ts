import { computeStrongETag } from './etag';

/**
 * 可被缓存并原样返回的 HTTP 表示：状态固定为 200，body 是最终输出的 JSON 字符串。
 * ETag 在构造时对 body 做 sha1，之后命中、陈旧回退都复用同一个值，保证 ETag 与实际返回的字节一致。
 */
export interface CatalogRepresentation {
  status: 200;
  body: string;
  etag: string;
  /** provider 给出的版本标记，只用于日志/调试，不参与 ETag */
  sourceVersion?: string;
}

/** provider 给出的版本标记，只用于日志/调试，不参与 ETag（ETag 一律由序列化后的响应体 sha1 生成）。 */
export interface RepresentationMeta {
  version?: string | null;
}

/** 把 provider 数据包装成 `{ success, data }` 响应体并按字节计算强 ETag。 */
export function createRepresentation(data: unknown, meta: RepresentationMeta = {}): CatalogRepresentation {
  const body = JSON.stringify({ success: true, data });
  const representation: CatalogRepresentation = { status: 200, body, etag: computeStrongETag(body) };
  if (meta.version) representation.sourceVersion = meta.version;
  return representation;
}
