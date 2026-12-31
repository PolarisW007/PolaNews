/**
 * 电子书目录：领域类型与可替换的数据源（provider）契约。
 *
 * 路由层只依赖 CatalogProvider，不关心数据来自内存样例、PostgreSQL 还是其它存储。
 * 要接入数据库时，实现同样的接口并在 runtime 中替换即可，这里不预设表结构。
 */

export interface CatalogSummary {
  id: string;
  title: string;
  author: string;
  language: string;
  tags: string[];
  chapterCount: number;
  /** ISO 8601 */
  updatedAt: string;
  /**
   * 不透明的版本标记：条目内容只要有变化就必须变化，是 provider 契约的一部分。
   * 仅供日志/调试以及数据源侧比较（例如列表 version 由条目 version 汇总）；
   * ETag 一律由序列化后的响应体 sha1 生成，不使用它。
   */
  version: string;
}

export interface CatalogChapter {
  index: number;
  title: string;
}

export interface CatalogItem extends CatalogSummary {
  summary: string;
  chapters: CatalogChapter[];
}

export interface CatalogPage {
  items: CatalogSummary[];
  /** 整个列表表示的版本标记，列表内容变化时必须变化 */
  version: string;
  /** 列表中最大的 updatedAt，ISO 8601 */
  updatedAt: string;
}

export interface CatalogProvider {
  list(): Promise<CatalogPage>;
  /** 找不到时返回 null，路由层映射为 404（不缓存） */
  getById(id: string): Promise<CatalogItem | null>;
}
