# SDD: PolaNews 电子书目录读接口缓存（过期回退）与 ETag/304

Date: 2026-12-30
Branch: `PolarisW007/catalog-cache`（基于 `origin/main` dd6a399，未 push、未开 PR）

## 1. Background and Target

为"电子书目录"新增两个只读接口，并在数据源与客户端之间加一层 Redis 读缓存：数据源抖动时在限定时间内回退旧值，数据源恢复后自动刷新；同时用强 ETag 让客户端用 304 省流量。仓库此前没有测试框架与 CI，本次一并补齐。

## 2. Current System Understanding

| Dimension | Project Fact | Evidence | Impact |
| --- | --- | --- | --- |
| 应用目录 | 生产实现位于 `app/`，根 `package.json` 用 `npm --prefix app` 转发脚本 | 根 `package.json` | 所有改动放在 `app/`，根只加转发脚本 |
| basePath | `basePath: '/polanews'` | `app/next.config.ts` | 实际 URL 为 `/polanews/api/catalog`；路由测试直接调用 `GET` 处理函数，不经服务器路由 |
| Redis 客户端 | `getRedis()`：ioredis，`lazyConnect`，`maxRetriesPerRequest: null` | `app/src/lib/queue/redis.ts` | 断连期间命令一直离线排队、不会 reject；缓存层必须自己加超时判定"不可用" |
| cacheGet/cacheSet | 出错一律返回 null，不区分未命中与不可用；全仓库无人调用 | `app/src/lib/queue/redis.ts` | 不复用，新建缓存模块 |
| 数据库 | PostgreSQL（pg），非 README 所写 SQLite | `app/src/lib/db/schema.ts` | 数据源接口化，本次不接库、不建表 |
| 测试/CI | 无测试框架、无测试文件、无 `.github/workflows`、无 test 脚本 | 仓库现状 | 引入 Vitest 与 GitHub Actions |
| lint | `npm run lint` 在 main 上已有 11 个错误（均在 `app/src/app/**/page.tsx`） | 本地运行 | CI 中全量 lint 设为非阻塞，新模块 lint 阻塞 |
| 响应风格 | API 返回 `{ success, data }` / `{ success: false, error }` | `app/src/app/api/*/route.ts` | 新接口沿用同一信封 |

## 3. Architecture Options

| Option | 一致性 | 复用 | 耦合 | 可验证性 | 部署风险 | Decision |
| --- | --- | --- | --- | --- | --- | --- |
| A：复用 `cacheGet/cacheSet` | 低 | 高 | 低 | 低（无法区分未命中/不可用，无法做过期回退） | 低 | Rejected |
| B：缓存模块自建 ioredis 客户端（`maxRetriesPerRequest: 1`） | 中 | 低 | 低 | 高 | 低（多一条连接、多一套重连） | Rejected |
| C：新建缓存模块，复用 `getRedis()` 客户端并对每次 Redis 操作加超时 + 熔断 | 高 | 高 | 低 | 高 | 低 | Selected |

### Decision

选择 C。理由：不增加连接数、不改 `queue/redis.ts` 与 BullMQ 行为；共享客户端"断连不 reject"的特性用显式超时（`CATALOG_REDIS_TIMEOUT_MS`）+ 熔断（`CATALOG_REDIS_COOLDOWN_MS`）兜住，Redis 恢复后由 ioredis 自动重连，缓存层无需任何人工干预。

## 4. Module Impact

| Module | Change | Reason | Risk |
| --- | --- | --- | --- |
| `app/src/lib/catalog/types.ts` | 新增 `CatalogProvider`（list / getById）与领域类型 | 数据源可替换 | Low |
| `app/src/lib/catalog/provider.ts` | 新增 `InMemoryCatalogProvider`（样例数据）、列表/条目 version 计算 | 未接库也能运行；version 是 provider 契约里的版本标记，仅供日志/调试与数据源侧比较，ETag 一律由序列化后的响应体 sha1 生成 | Low |
| `app/src/lib/catalog/etag.ts` | 强 ETag = 对实际响应字节做 sha1（provider version 只作调试信息）、`If-None-Match` 弱比较 | T3 + 审查修复 | Low |
| `app/src/lib/catalog/representation.ts` | 可缓存的表示（body + etag），保证 ETag 与字节一致 | 命中/陈旧路径复用同一 ETag | Low |
| `app/src/lib/catalog/cache.ts` | `CatalogCache.read()`：hit / miss / stale / bypass / error；超时、熔断、结构化日志 | T2 | Medium（超时与熔断参数需观察） |
| `app/src/lib/catalog/respond.ts` | 结果 → 200/304/404/503 响应与头 | T3 | Low |
| `app/src/lib/catalog/runtime.ts` | 单例装配（默认 `getRedis()` + 内存 provider）、`listCatalog` / `getCatalogItem` | 路由保持 3 行 | Low |
| `app/src/app/api/catalog/route.ts`、`[id]/route.ts` | 新增 GET | 对外接口 | Low |
| `app/package.json` | devDependency `vitest@^4.1.12`；脚本 `test` / `typecheck` / `wait:redis` | T1 | Low |
| `app/vitest.config.mts`、`app/tests/**` | 测试框架、Redis 全局前置检查、用例 | T1/T4 | Low |
| `.github/workflows/ci.yml` | CI with services.redis | T1 | Low |
| `README.md`、`app/README.md` | 本地测试说明、缓存配置表 | 文档 | Low |
| `app/src/lib/queue/redis.ts` | **未修改** | 约束 | — |

## 5. Data Flow

```mermaid
flowchart TD
  R["GET /polanews/api/catalog[/id]"] --> RT["runtime.listCatalog / getCatalogItem"]
  RT --> C["CatalogCache.read(key, source)"]
  C -->|enabled=false 或 熔断中| B["bypass: 直连 source"]
  C --> G["Redis GET (timeout redisTimeoutMs)"]
  G -->|超时/错误| BR["熔断 redisCooldownMs → bypass"]
  G -->|无条目| M["miss: source → SET EX(ttl+maxStale)"]
  G -->|年龄 < TTL| H["hit"]
  G -->|已过期| S["source (timeout sourceTimeoutMs)"]
  S -->|成功| M
  S -->|失败/超时 且 staleAge ≤ maxStale| ST["stale: 旧值 + Warning 110 + JSON 日志"]
  S -->|失败/超时 且 staleAge > maxStale| E503["error → 503 no-store"]
  B -->|失败| E503
  H --> P["respondCatalog(result, If-None-Match)"]
  M --> P
  ST --> P
  B --> P
  P -->|If-None-Match 命中| R304["304 空体, 同 ETag/Cache-Control/X-Cache"]
  P -->|否则| R200["200 + ETag + Cache-Control"]
```

## 6. Cache Entry 与 TTL

```json
{ "v": 1, "body": "<最终 JSON 字符串>", "etag": "\"<sha1>\"", "storedAt": 1767619200000, "ttlMs": 300000 }
```

- Redis key：`polanews:catalog:v1:list`、`polanews:catalog:v1:item:<id>`。
- Redis 侧 TTL = `ttl + maxStale`（默认 3900s），让旧值能活到回退窗口结束；应用层按 `storedAt` 判定新鲜/陈旧。
- 陈旧年龄 = `now − storedAt − ttlMs`（使用写入时生效的 TTL），在**决定回退那一刻**重新取 `now` 计算，包含数据源耗时（最长到超时）；跨越 max-stale 边界即 503。
- 陈旧路径不写回、不延长 TTL；配置下调 max-stale 后旧条目仍会被应用层的 `stale-too-old` 分支拒绝。
- 日志调用（`emit`）包在 try/catch 里：logger 自身抛错不会让 `read()` reject。

## 7. Interfaces

```ts
interface CatalogProvider { list(): Promise<CatalogPage>; getById(id: string): Promise<CatalogItem | null> }
class CatalogCache {
  constructor(deps: { options: CatalogCacheOptions; redis: () => RedisLike; now?: () => number; log?: CacheLogger })
  read(name: string, source: () => Promise<CatalogRepresentation | null>): Promise<CatalogReadResult>  // 永不 reject
}
respondCatalog(result: CatalogReadResult, ifNoneMatch: string | null): Response
getCatalogRuntime() / configureCatalogRuntime(overrides)   // 接入数据库 provider 时替换 provider
```

`RedisLike` 只要求 `get` 与 `set(key, value, 'EX', seconds)`，ioredis 实例可直接传入。

## 7.1 ETag 与 Cache-Control

- 强 ETag = `sha1(实际响应体字节)`。provider 的 `version` 只作为 `sourceVersion` 记录在缓存条目与陈旧日志里，不参与 ETag；`updatedAt` 是响应体字段，随字节一起参与哈希，不再单独使用：响应信封或默认值变化时字节会变而 version 不一定变，强 ETag 的契约是"字节变了 ETag 必须变"。
- `Cache-Control`：刚写回 `public, max-age=<TTL>`；命中 `public, max-age=<floor(TTL − 年龄)>`（最小 0）；陈旧回退（含 304）`no-cache`（可存但每次必须 revalidate，客户端因此能带旧 ETag 发条件请求）；404 / 503 `no-store`。

## 8. Error Handling

- 数据源：`Promise.race` 式超时（`TimeoutError`），超时后原 promise 的落定被吞掉，不产生未处理 rejection。
- Redis：GET/SET 超时或错误 → 视为不可用 → 熔断一个窗口；窗口内不再等待 Redis。
- 对客户端：503/404 只含 `code` 与通用文案；错误详情只进结构化日志（`catalog.cache.stale` / `stale_rejected` / `source_failed` / `redis_unavailable`）。

## 9. Testing Strategy

- 真实 Redis（CI services / 本地 docker `redis:7-alpine`），`tests/setup/require-redis.ts` 在 Redis 不可用时让整次运行失败。
- 时间：`vi.useFakeTimers({ toFake: [setTimeout, clearTimeout, setInterval, clearInterval, Date] })` + `vi.setSystemTime`，不 sleep；ioredis 的真实网络 I/O 不受影响。
- A8 / A9 用一个指向真实 Redis 的 TCP 代理：端口由代理先独占（`listen(0)`），不依赖"某个端口恰好没人在听"；A9 模拟"宕机 → 同地址恢复"，验证同一客户端/同一缓存实例自动回到 A5 路径。
- A6 的超时断言：推进 2999ms 时请求仍未落定，推进到 3000ms 才回退；真实耗时远小于 3s。
- 每个用例独立 key 前缀，`afterAll` 只清理自己的前缀（SCAN + DEL），不碰本地 Redis 其它数据。

## 10. Rollback

`CATALOG_CACHE_ENABLED=false`（跳过缓存，接口仍可用）→ 或移除 `api/catalog` 路由与 `lib/catalog`。

## 11. Open Questions for Owner

- 全量 lint 的 11 个历史错误清理后，CI 的 lint 步骤应删除 `continue-on-error`。
- 并发请求同时遇到过期时会多次回源（未做请求合并/锁），目录数据量小，暂不处理。

## 12. Review Fixes（2026-12-30，只读审查 PASS-with-nits）

1. ETag 改为对实际响应字节做 sha1（原按 provider version 推导，字节变化而 version 不变时客户端会凭 304 持有旧内容）。
2. 陈旧年龄在决定回退那一刻重新计算（含数据源耗时），新增跨越 max-stale 边界的用例。
3. 命中时 `max-age` 改为剩余新鲜期。
4. `wait-for-redis.mjs` 输出屏蔽 REDIS_URL 中的密码（`app/scripts/redis-url.mjs`）。
5. CI 增加 `permissions: contents: read` 与 `npm --prefix app run build` 步骤。
6. 缓存层日志调用包 try/catch，logger 抛错不影响读路径。
7. 测试 `spyOn` 在 `afterEach` 统一 `restoreAllMocks`。
8. A8 / A9 的端口改为由代理独占（`listen(0)`），移除 `getClosedPort`。
9. A6 的耗时断言改为"2999ms 未落定、3000ms 回退"的非平凡断言。
10. 陈旧回退 `Cache-Control` 由 `no-store` 改为 `no-cache`。
