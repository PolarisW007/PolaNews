# PRD: 电子书目录读接口（缓存回退 + ETag/304）

Date: 2026-12-30
Status: 已实现并按只读审查意见修复（分支 `PolarisW007/catalog-cache`，未 push、未开 PR）
关联：需求 `requirements/2026-12-30-catalog-cache-requirements.md`、方案 `architecture/2026-12-30-catalog-cache-sdd.md`

## 1. 背景与问题

电子书目录是读多写少的数据，直接每次查数据源会有两个问题：数据源（将来是数据库）抖动时接口直接 5xx；重复请求浪费带宽。本 PRD 定义目录的只读接口、Redis 缓存回退策略和条件请求语义。

## 2. 目标用户与价值

| 用户 | 价值 |
| --- | --- |
| 客户端 / 前端 | 数据源抖动时仍能在限定时间内拿到旧目录（200 而非 503） |
| 客户端 / 前端 | `ETag` + `If-None-Match` 让未变化的目录以 304 返回，省流量 |
| 维护者 | 环境变量调节 TTL / max-stale / 超时；`CATALOG_CACHE_ENABLED=false` 一键回滚 |
| 开发者 | 数据源接口化，后续接数据库不改路由与缓存层 |

## 3. 接口定义

| 接口 | 说明 |
| --- | --- |
| `GET /polanews/api/catalog` | 目录列表。响应 `{ success: true, data: { items: CatalogSummary[], version, updatedAt } }` |
| `GET /polanews/api/catalog/[id]` | 目录详情。响应 `{ success: true, data: CatalogItem }`，`chapters` 为章节列表 |
| id 不存在或非法 | 404 `{ success: false, code: 'CATALOG_NOT_FOUND', error: '目录不存在' }`，`Cache-Control: no-store`，不缓存 |
| 数据源不可用且无可用旧值 | 503 `{ success: false, code: 'CATALOG_SOURCE_UNAVAILABLE' | 'CATALOG_STALE_TOO_OLD', error }`，`Cache-Control: no-store`，`X-Cache: error`，不含堆栈 |

响应头：

| 头 | 取值 | 说明 |
| --- | --- | --- |
| `X-Cache` | `hit` / `miss` / `stale` / `bypass` / `error` | 本次响应走了哪条路径 |
| `ETag` | `"<sha1>"` 强 ETag | 对实际响应字节做 sha1；provider 的 `version` / `updatedAt` 只作调试信息，不参与 ETag（字节变了 ETag 必须变） |
| `Cache-Control` | 刚写回：`public, max-age=<TTL>`；命中：`public, max-age=<剩余新鲜期>`（TTL − 年龄，向下取整，最小 0）；陈旧回退：`no-cache`；404/503：`no-store` | 陈旧值用 `no-cache`（可存但每次必须 revalidate），客户端才能带旧表示的 ETag 发条件请求 |
| `Warning` | `110 polanews "Response is stale"` | 仅陈旧回退（含其 304） |

## 4. 缓存与回退规则

1. 命中且未过期（年龄 < TTL）：直接返回，`X-Cache: hit`，不调数据源。
2. 已过期：在 `CATALOG_SOURCE_TIMEOUT_MS`（默认 3000ms）内数据源成功 → 写回 Redis（TTL = TTL + max-stale）→ `X-Cache: miss`。
3. 已过期且数据源失败/超时，陈旧年龄 ≤ `CATALOG_CACHE_MAX_STALE_SECONDS`（默认 3600s）→ 返回旧值，`X-Cache: stale` + `Warning: 110`，`Cache-Control: no-cache`；不写回、不延长 TTL；打一条结构化 JSON 日志。陈旧年龄按**决定回退那一刻**计算（包含数据源耗时），所以数据源耗时跨越 max-stale 边界时返回 503。
4. 陈旧年龄 > max-stale → 503，`no-store`，无 stale 头。
5. Redis 不可用 → 直连数据源：成功 200 `X-Cache: bypass`（不写回）/ 失败 503；不抛未捕获异常；熔断 `CATALOG_REDIS_COOLDOWN_MS` 后自动重试 Redis。
6. `CATALOG_CACHE_ENABLED=false` → 跳过缓存（`X-Cache: bypass`），用于回滚。

## 5. 条件请求

- 请求带 `If-None-Match`（支持逗号分隔列表、`W/` 弱标记、`*`）且命中当前表示的 ETag → 304，空体，带同样的 `ETag`、`Cache-Control`、`X-Cache`。
- 陈旧回退响应的 `ETag` 对应实际返回的旧表示；客户端带该 ETag → 304 且 `X-Cache: stale`。

## 6. 非目标

写接口、UI 页面、分页/搜索、数据库 schema、对 `queue/redis.ts` 与 BullMQ 行为的修改。

## 7. 验收

见需求文档 A4–A15 与测试报告 `test-reports/2026-12-30-catalog-cache-test.md`。
