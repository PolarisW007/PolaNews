# 2026-12-30 电子书目录缓存（过期回退 / ETag / CI）测试报告

## 结论

通过。`npm --prefix app run typecheck` 0 错误；`npm --prefix app test` 5 个文件 37 个用例全部通过（真实 Redis `redis:7-alpine`，server 7.4.8）；连续运行 6 次结果一致；Redis 不可用时整次运行以非 0 退出（不 skip）。全量 `npm --prefix app run lint` 仍有 main 上既有的 11 个错误（均在 `app/src/app/**/page.tsx`），本次新增文件 `eslint` 0 问题。

## 环境

- 本地：Node v22.22.2（与 `.node-version` 一致，通过 `npx -p node@22.22.2` 取得；系统默认 Node 25.9.0 与 Homebrew node@22 不可用/损坏），npm 11.12.1，macOS arm64。
- Redis：docker（colima）`redis:7-alpine`，本地镜像 id `8b81dd37ff02`，Redis 7.4.8，映射到 `localhost:6390`（6379 被本机 Homebrew Redis 8.6.2 占用）。注：`docker pull redis:7-alpine` 因网络 EOF 失败，使用的是本机已缓存的同名镜像，digest 可能与当前上游不完全一致。
- 另在本机 Redis 8.6.2（默认 `redis://localhost:6379`）上也跑了一遍，37/37 通过，测试前后 `dbsize` 不变、无残留 key。

## 验证命令与结果

```bash
# 1. 启动与 CI 同镜像的 Redis
docker run -d --name polanews-catalog-test-redis -p 6390:6379 redis:7-alpine
docker exec polanews-catalog-test-redis redis-cli ping          # PONG

# 2. 等待就绪（CI 同一脚本）
REDIS_URL=redis://localhost:6390 npm --prefix app run wait:redis  # Redis ready at redis://localhost:6390

# 3. 测试
REDIS_URL=redis://localhost:6390 npm --prefix app test
#  [vitest] Redis ready at redis://localhost:6390 (server 7.4.8)
#   Test Files  5 passed (5)
#        Tests  37 passed (37)
#   Duration  ~0.9s

# 4. Redis 不可用 → 必须失败
REDIS_URL=redis://127.0.0.1:1 npm test
#  Error: Redis is required to run the test suite but is not reachable at redis://127.0.0.1:1: connect ECONNREFUSED 127.0.0.1:1
#  exit=1

# 5. lint / typecheck
npm --prefix app run lint            # ✖ 30 problems (11 errors, 19 warnings) —— 与 main 基线完全相同，全部为既有 page.tsx 问题
cd app && npx eslint src/lib/catalog src/app/api/catalog tests vitest.config.mts scripts/wait-for-redis.mjs   # 0 问题
npm --prefix app run typecheck       # 通过
```

### 真实服务器冒烟（`next build` + `next start -p 3977`，basePath 生效）

```
GET /polanews/api/catalog            → 200  x-cache: hit   etag: "dc43a948…"  cache-control: public, max-age=300
GET /polanews/api/catalog/hongloumeng→ 200  x-cache: miss  etag: "0b9c5867…"
GET /polanews/api/catalog/nope       → 404  cache-control: no-store
GET /api/catalog（无 basePath）       → 404
GET … If-None-Match: "dc43a948…"      → 304  同 etag / cache-control / x-cache: hit
GET … If-None-Match: "bogus", "dc43…" → 304；If-None-Match: "bogus" → 200
redis-cli ttl polanews:catalog:v1:list → 3889（= 300 + 3600 − 已过秒数）
docker stop redis → GET              → 200  x-cache: bypass  time_total=0.508s（= CATALOG_REDIS_TIMEOUT_MS 500）
日志：{"time":"…","level":"warn","event":"catalog.cache.redis_unavailable","key":"polanews:catalog:v1:list","cooldownMs":5000,"error":{"name":"TimeoutError","message":"redis timed out after 500ms",…}}
docker start redis → 第 5 次请求起   → 200  x-cache: hit（无进程重启、无人工干预）
```

（`next start` 需要 Postgres 才能加载 instrumentation，冒烟时临时起了一个 `postgres:16-alpine` 容器，与本次改动无关。）

## 验收 ID ↔ 测试用例

| 验收 ID | 测试文件 | 用例名 |
| --- | --- | --- |
| A4 | `app/tests/catalog/cache-fallback.test.ts` | `A4 命中未过期 → 直接返回缓存值，数据源未被调用` |
| A5 | `app/tests/catalog/cache-fallback.test.ts` | `A5 过期 + 数据源正常 → 新内容、写回 Redis、X-Cache: miss` |
| A6 | `app/tests/catalog/cache-fallback.test.ts` | `A6 过期 + 数据源超时 + 陈旧年龄 ≤ max-stale → 200 旧值 + X-Cache: stale + Warning: 110，耗时 ≤ 超时 + 50ms，日志 1 条`；`A6 过期 + 数据源抛错 + 陈旧年龄 ≤ max-stale → 同样回退旧值` |
| A7 | `app/tests/catalog/cache-fallback.test.ts` | `A7 陈旧年龄 > max-stale → 503，Cache-Control: no-store，无 stale 头` |
| A8 | `app/tests/catalog/cache-fallback.test.ts` | `A8 Redis 连接拒绝 → 直连数据源：成功 200 X-Cache: bypass / 失败 503` |
| A9 | `app/tests/catalog/cache-fallback.test.ts` | `A9 Redis 恢复后 → 自动回到 A5 路径（过期 → 数据源 → 写回 → miss → hit），无人工干预` |
| A10 | `app/tests/catalog/routes.test.ts` | `A10 无 If-None-Match → 200 + 强 ETag + Cache-Control` |
| A11 | `app/tests/catalog/routes.test.ts` | `A11 带 A10 的 ETag → 304 空体，同 ETag，有 Cache-Control` |
| A12 | `app/tests/catalog/routes.test.ts` | `A12 错误 ETag → 200 + 当前内容` |
| A13 | `app/tests/catalog/routes.test.ts` | `A13 数据变更后旧 ETag → 200 + 新内容，ETag 变化` |
| A14 | `app/tests/catalog/routes.test.ts` | `A14 陈旧回退状态下带旧表示的 ETag → 304 且 X-Cache: stale` |
| A15 | `app/tests/catalog/routes.test.ts` | `A15 If-None-Match 列表含当前 ETag → 304`；`A15 补充：If-None-Match: * 以及弱标记 W/<ETag> 也命中 304` |

补充用例：详情接口（缓存命中、ETag 来自条目 version、未知/非法 id → 404 不缓存）、回滚开关 `CATALOG_CACHE_ENABLED=false`（不读写 Redis）、损坏缓存条目视为未命中并覆盖、ETag 生成优先级与 If-None-Match 解析（`etag.test.ts`）、配置读取（`cache-options.test.ts`）、内存 provider 版本计算（`provider.test.ts`）。

## 时间控制方式

- A4–A8、A10–A15：`vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout','setInterval','clearInterval','Date'] })` + `vi.setSystemTime(T0 ± …)`，没有 sleep；ioredis 的真实 socket I/O 不受影响。A6 中 `vi.advanceTimersByTimeAsync(3000)` 触发数据源超时，断言假时钟耗时恰为 3000ms（≤ 3050ms）且真实耗时 < 3s。
- A9 依赖真实网络（ioredis 重连退避），使用真实时钟与 `vi.waitFor` 轮询；用一个指向真实 Redis 的 TCP 代理模拟"宕机 → 同地址恢复"。

## 风险与说明

- CI 的全量 lint 因历史错误为非阻塞；新模块与测试目录的 lint 为阻塞。
- vitest 4.1.12 依赖 vite 8，安装时 5 个既有传递依赖被 npm 在 semver 范围内升级（postcss 8.5.8→8.5.35、nanoid 3.3.11→3.3.20、source-map-js 1.2.1→1.3.0、tinyglobby 0.2.15→0.2.17、picomatch 4.0.3→4.0.7）；`npm run build` 与 typecheck 均通过。
