# 2026-12-30 电子书目录缓存（过期回退 / ETag / CI）测试报告

## 结论

通过。只读审查（PASS-with-nits）提出的 10 项意见已全部修复并重跑证据：`npm --prefix app run typecheck` 0 错误；`npm --prefix app test` 6 个文件 42 个用例全部通过（真实 Redis `redis:7-alpine`，server 7.4.8），连续 6 次结果一致；Redis 不可用时整次运行以非 0 退出（不 skip）；新增/改动文件 `eslint` 0 问题；全量 `npm --prefix app run lint` 仍为 main 上既有的 11 个错误（无新增）；`npm --prefix app run build` 通过。

## 环境

- 本地：Node v22.22.2（与 `.node-version` 一致，通过 `npx -y -p node@22.22.2` 取得；系统默认 Node 25.9.0 不在 vitest 5 engines 内，Homebrew node@22 损坏），npm 11.12.1，macOS arm64。
- Redis：docker（colima）`redis:7-alpine`，本地镜像 id `8b81dd37ff02`，Redis 7.4.8，映射到 `localhost:6390`（容器 `polanews-catalog-test-redis`；6379 被本机 Homebrew Redis 8.6.2 占用）。`docker pull redis:7-alpine` 因网络 EOF 失败，使用的是本机已缓存的同名镜像，digest 可能与当前上游不完全一致。

## 验证命令与结果（审查修复后重跑）

```bash
docker run -d --name polanews-catalog-test-redis -p 6390:6379 redis:7-alpine
docker exec polanews-catalog-test-redis redis-cli ping            # PONG（redis_version:7.4.8）

REDIS_URL=redis://localhost:6390 npx -y -p node@22.22.2 npm --prefix app test
#  [vitest] Redis ready at redis://localhost:6390 (server 7.4.8)
#   Test Files  6 passed (6)
#        Tests  42 passed (42)
#   Duration  ~1.1s   （连续 6 次一致）

npx -y -p node@22.22.2 npm --prefix app run typecheck              # 通过，exit 0
cd app && npx eslint src/lib/catalog src/app/api/catalog tests vitest.config.mts scripts/wait-for-redis.mjs scripts/redis-url.mjs   # 0 问题
npx -y -p node@22.22.2 npm --prefix app run lint                   # ✖ 30 problems (11 errors, 19 warnings)，与 main 基线完全一致
REDIS_URL=redis://localhost:6390 npx -y -p node@22.22.2 npm --prefix app run build   # ✓ Compiled successfully；路由表含 /api/catalog、/api/catalog/[id]
REDIS_URL=redis://127.0.0.1:1 npx -y -p node@22.22.2 npm test      # exit 1：Redis is required to run the test suite … connect ECONNREFUSED 127.0.0.1:1
```

全量 lint 的 11 个错误（全部为既有 `app/src/app/**/page.tsx`，catalog/tests 目录 0 个）：`broadcast/page.tsx` react/no-unescaped-entities ×2；`category/[name]/page.tsx` preserve-manual-memoization ×1、set-state-in-effect ×2；`digest/page.tsx` no-unescaped-entities ×2；`saved/page.tsx` set-state-in-effect ×1；`search/page.tsx` set-state-in-effect ×2；`starred/page.tsx` set-state-in-effect ×1。

### 真实服务器冒烟（`next build` + `next start -p 3978`，basePath 生效，CATALOG_CACHE_TTL_SECONDS=60）

```
GET /polanews/api/catalog（首次）   → 200  x-cache: miss  cache-control: public, max-age=60  etag: "5a2780470a92…"
shasum -a 1 body                      = "5a2780470a92…"   （ETag = 实际响应字节的 sha1）
2s 后再请求                           → 200  x-cache: hit   cache-control: public, max-age=57（剩余新鲜期，向下取整）
带 ETag 请求                          → 304  同 etag  cache-control: public, max-age=57
详情 首次 / 1s 后                     → miss max-age=60 / hit max-age=58
docker stop redis → GET              → 200  x-cache: bypass  time_total=0.505s（= CATALOG_REDIS_TIMEOUT_MS 500）
日志 {"level":"warn","event":"catalog.cache.redis_unavailable","key":"polanews:catalog:v1:list",…}
docker start redis → 第 5 次请求起   → x-cache: hit（无进程重启、无人工干预）
```

注：上面 `max-age=57` / `max-age=58` 比按 `sleep 2` / `sleep 1` 直算的 58 / 59 少 1，是因为实际经过的时间 = sleep + curl 进程与请求开销（约 2.3s / 1.3s），再按 `floor(TTL − 年龄)` 向下取整；公式本身由假时钟用例精确验证（A4：59s → 1、59.9s → 0；A11：10s → 50；详情：1s → 59）。

（`next start` 需要 Postgres 才能加载 instrumentation，冒烟时临时起了 `postgres:16-alpine` 容器，已删除；`next build` 本身不需要 Postgres。）

## 验收 ID ↔ 测试用例

| 验收 ID | 测试文件 | 用例名 |
| --- | --- | --- |
| A4 | `app/tests/catalog/cache-fallback.test.ts` | `A4 命中未过期 → 直接返回缓存值，数据源未被调用；max-age 为剩余新鲜期`（59s 时 `max-age=1`，59.9s 时 `max-age=0`） |
| A5 | 同上 | `A5 过期 + 数据源正常 → 新内容、写回 Redis、X-Cache: miss`（写回后 `max-age=60`；Redis 内 storedAt/etag/version 与 TTL≈3600+60） |
| A6 | 同上 | `A6 过期 + 数据源超时 + 陈旧年龄 ≤ max-stale → 200 旧值 + X-Cache: stale + Warning: 110，耗时 ≤ 超时 + 50ms，日志 1 条`（推进 2999ms 未落定、3000ms 回退；真实耗时 <3s；陈旧年龄按回退时刻 = 3001ms；日志 1 条含 sourceDurationMs=3000；`Cache-Control: no-cache`）；`A6 过期 + 数据源抛错 + 陈旧年龄 ≤ max-stale → 同样回退旧值` |
| A7 | 同上 | `A7 陈旧年龄 > max-stale → 503，Cache-Control: no-store，无 stale 头`；边界：`A7 边界：请求时陈旧年龄 ≤ max-stale，数据源耗时后仍未超限 → 回退旧值，陈旧年龄按回退时刻计算`；`A7 边界：请求时陈旧年龄 ≤ max-stale，但数据源耗时跨越了 max-stale 边界 → 503 而不是旧值`；`A7 边界：请求时陈旧年龄 ≤ max-stale，数据源一直挂到超时且超时后已超限 → 503` |
| A8 | 同上 | `A8 Redis 连接拒绝 → 直连数据源：成功 200 X-Cache: bypass / 失败 503`（端口由代理先独占再释放；与 queue/redis.ts 同配置的从未连接成功的客户端；熔断；afterAll 断言无 unhandledRejection） |
| A9 | 同上 | `A9 Redis 恢复后 → 自动回到 A5 路径（过期 → 数据源 → 写回 → miss → hit），无人工干预`（代理 listen(0) 独占端口 → 关闭 → 同端口恢复，同一客户端/同一缓存实例） |
| A10 | `app/tests/catalog/routes.test.ts` | `A10 无 If-None-Match → 200 + 强 ETag + Cache-Control`（ETag = sha1(响应体)） |
| A11 | 同上 | `A11 带 A10 的 ETag → 304 空体，同 ETag，有 Cache-Control`（10s 后的 304 `max-age=50`） |
| A12 | 同上 | `A12 错误 ETag → 200 + 当前内容` |
| A13 | 同上 | `A13 数据变更后旧 ETag → 200 + 新内容，ETag 变化` |
| A14 | 同上 | `A14 陈旧回退状态下带旧表示的 ETag → 304 且 X-Cache: stale`（200 与 304 均 `Cache-Control: no-cache`） |
| A15 | 同上 | `A15 If-None-Match 列表含当前 ETag → 304`；`A15 补充：If-None-Match: * 以及弱标记 W/<ETag> 也命中 304` |

补充用例：详情接口（命中 `max-age=59`、ETag = sha1(响应体)、未知/非法 id → 404 不缓存）、回滚开关 `CATALOG_CACHE_ENABLED=false`（不读写 Redis）、损坏缓存条目视为未命中并覆盖、logger 抛错不影响 read（四条日志路径）、ETag 按字节（version 相同字节不同 → ETag 变）、If-None-Match 解析（`etag.test.ts`）、REDIS_URL 密码屏蔽与 `wait-for-redis` 子进程输出（`wait-for-redis.test.ts`）、配置读取（`cache-options.test.ts`）、内存 provider（`provider.test.ts`）。

## 时间控制方式

- 假时钟：`vi.useFakeTimers({ toFake: [setTimeout, clearTimeout, setInterval, clearInterval, Date] })` + `vi.setSystemTime`，没有 sleep；ioredis 的真实 socket I/O 不受影响。推进假时钟前先 `await source.invoked()`，确保 Redis 读取已完成、数据源已开始计时。
- A9 依赖真实网络重连，使用真实时钟与 `vi.waitFor` 轮询。
- 所有 `vi.spyOn` 在 `afterEach` 中 `vi.restoreAllMocks()`。

## 风险与说明

- CI 的全量 lint 因历史错误为非阻塞；新模块与测试目录的 lint 为阻塞；CI 含 `permissions: contents: read` 与 `npm --prefix app run build`。
- vitest 4.1.12 依赖 vite 8，安装时 5 个既有传递依赖被 npm 在 semver 范围内升级（postcss、nanoid、source-map-js、tinyglobby、picomatch）；`npm run build` 与 typecheck 均通过。
