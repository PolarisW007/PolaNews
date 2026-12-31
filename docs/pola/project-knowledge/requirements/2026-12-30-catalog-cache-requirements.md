# Requirement: 电子书目录读接口 Redis 缓存（过期回退）、ETag/304 与带 Redis 的 CI

Date: 2026-12-30
Risk: P2（新增只读接口与缓存模块；不改数据库 schema、不改队列行为、不改部署与生产配置）

## Original Request

协调者派发：在 PolaNews 仓库实现"电子书目录"读接口的 Redis 缓存（过期回退）、ETag/304 条件请求，以及带 Redis 的 CI，并补齐测试。做完停下报告，不 push、不开 PR。

## Goal

- 新增电子书目录的只读接口（列表 + 详情），数据源可替换，默认用内存样例数据。
- 读接口经 Redis 缓存：命中直接返回；过期后回源刷新；回源失败时在限定时间内回退旧值；超过限定返回 503。
- 200 响应带强 ETag 与 `Cache-Control: public, max-age=<TTL>`，支持 `If-None-Match` → 304。
- 仓库具备可运行的测试框架与 GitHub Actions CI（含 Redis service），依赖 Redis 的测试在 Redis 不可用时必须失败而不是跳过。

## Users

- PolaNews 前端/客户端：读取目录列表与详情，利用 ETag/304 省流量。
- PolaNews 维护者：通过环境变量调节 TTL、max-stale、超时与回滚开关；通过 CI 验证改动。
- 后续接入数据库的开发者：实现 `CatalogProvider` 接口替换数据源，不需要改路由与缓存层。

## Scope

- `app/src/lib/catalog/`：types / provider / etag / representation / cache / respond / runtime。
- `app/src/app/api/catalog/route.ts`、`app/src/app/api/catalog/[id]/route.ts`（实际路径带 basePath：`/polanews/api/catalog`、`/polanews/api/catalog/[id]`）。
- Vitest 引入、`test` / `typecheck` / `wait:redis` 脚本、`app/tests/` 测试、`tests/setup/require-redis.ts` 全局前置检查。
- `.github/workflows/ci.yml`（services.redis = redis:7-alpine）。
- README 本地测试说明。

## Non-Goals

- 不做写接口、不做 UI 页面、不做分页/搜索等超出目录列表/详情的功能。
- 不发明数据库 schema；本次不接数据库。
- 不改 `app/src/lib/queue/redis.ts` 的导出与 BullMQ 行为。
- 不改 deploy 与生产配置，不 push，不开 PR。

## Owner Decisions（照此执行）

- 回退策略：允许回退并设时间上限，max-stale 默认 3600 秒，`CATALOG_CACHE_MAX_STALE_SECONDS` 可配。
- CI：GitHub Actions `services.redis`（镜像 `redis:7-alpine`，health-cmd `redis-cli ping`），就绪后再跑测试；依赖 Redis 的测试在 Redis 不可用时必须失败，不能 skip。
- 使用 Pi 直连智谱 GLM（本次执行模型 glm-5.4）。

## Assumptions

- `app/` 是生产实现目录，根 `package.json` 通过 `npm --prefix app` 调脚本。
- 共享 Redis 客户端 `maxRetriesPerRequest: null`（BullMQ 需要），断连期间命令不会 reject；缓存模块通过显式超时判定 Redis 不可用。
- "陈旧年龄"定义为：当前时间 − 条目写入时间 − TTL（即超过新鲜期多久）。
- 验收 ID 从 A4 起由协调者给定；A1–A3 不在本次派发范围内。

## Acceptance Criteria

- A4 命中未过期 → 直接返回，数据源未被调用。
- A5 过期 + 数据源正常 → 新内容、写回 Redis、`X-Cache: miss`。
- A6 过期 + 数据源失败/超时 + 陈旧年龄 ≤ max-stale → 200 旧值、`X-Cache: stale`、`Warning: 110`，耗时 ≤ 超时 + 50ms，结构化日志 1 条。
- A7 陈旧年龄 > max-stale → 503、`Cache-Control: no-store`、无 stale 头。
- A8 Redis 连接拒绝 → 直连数据源：成功 200 `X-Cache: bypass` / 失败 503，不抛未捕获异常，错误响应不含堆栈。
- A9 Redis 恢复后 → 自动回到 A5 路径，无人工干预。
- A10 无 If-None-Match → 200 + 强 ETag + `Cache-Control`。
- A11 带 A10 的 ETag → 304 空体、同 ETag、有 `Cache-Control`。
- A12 错误 ETag → 200 + 当前内容。
- A13 数据变更后旧 ETag → 200 + 新内容，ETag 变化。
- A14 陈旧回退状态下带旧表示的 ETag → 304 且 `X-Cache: stale`。
- A15 If-None-Match 列表含当前 ETag → 304。
- T1 CI：`ci.yml` 在 push / pull_request 到 main 时运行；lint → 类型检查 → 等待 Redis → `vitest run` → `next build`；`permissions: contents: read`。
- 审查修复（2026-12-30）：ETag 对实际响应字节做 sha1（provider version 只作调试信息）；陈旧年龄按回退那一刻计算；命中时 `max-age` 为剩余新鲜期；陈旧回退 `Cache-Control: no-cache`；`wait-for-redis` 输出屏蔽密码；logger 抛错不影响读路径。

## Stability and Security Gate

- Risk level: P2.
- 回滚开关：`CATALOG_CACHE_ENABLED=false` 跳过缓存；或移除 `api/catalog` 路由与 `lib/catalog`。
- Redis 故障：读接口降级为直连数据源，最多多等一次 `CATALOG_REDIS_TIMEOUT_MS`，其余请求在熔断窗口内直接回源；不影响 BullMQ。
- 信息泄露：503/404 响应体只含 code 与通用文案，不含堆栈与内部错误信息。
