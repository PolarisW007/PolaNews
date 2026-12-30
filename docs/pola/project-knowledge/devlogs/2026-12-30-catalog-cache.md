# Devlog: 电子书目录读接口 Redis 缓存（过期回退）、ETag/304 与带 Redis 的 CI

Date: 2026-12-30
Mode: A2A implement（协调者派发的 worker 任务），只做本地分支，不 push、不开 PR。
Branch: `PolarisW007/catalog-cache`（基于 `origin/main` dd6a399）
Model: zai-coding-cn/glm-5.4（Pi 直连智谱 GLM，未切换模型）

## Goal

- T1 引入 Vitest 与 GitHub Actions CI（services.redis = redis:7-alpine），补本地跑测试的 README。
- T2 电子书目录读接口（列表 + 详情）+ Redis 缓存过期回退（max-stale 默认 3600s，可配）。
- T3 强 ETag / 304 条件请求。
- T4 覆盖 A4–A15 的测试，时间相关用例用假时钟，不 sleep。

## Planned Changes（全部完成）

- `app/src/lib/catalog/{types,provider,etag,representation,cache,respond,runtime}.ts`
- `app/src/app/api/catalog/route.ts`、`app/src/app/api/catalog/[id]/route.ts`
- `app/package.json`：`vitest@^4.1.12`（dev）、脚本 `test` / `typecheck` / `wait:redis`；`app/package-lock.json`
- 根 `package.json`：`test` / `typecheck` 转发脚本
- `app/vitest.config.mts`、`app/scripts/wait-for-redis.mjs`
- `app/tests/{helpers,setup,catalog}/*`
- `.github/workflows/ci.yml`
- `README.md`、`app/README.md`
- `docs/pola/project-knowledge/{requirements,specs,architecture,test-reports}/2026-12-30-catalog-cache-*.md`、本 devlog

## Stability and Security Gate

- Risk level: P2。
- 未修改 `app/src/lib/queue/redis.ts`（导出与 BullMQ 行为不变，`git diff` 为空），缓存模块只复用 `getRedis()` 并对每次 Redis 操作加显式超时与熔断。
- 无数据库 schema 变更、无写接口、无 UI、未触碰 deploy 与生产配置、未动主工作树。
- 错误响应（404/503）只含 code 与通用文案，不含堆栈与内部错误信息；错误详情只进结构化日志。
- 回滚：`CATALOG_CACHE_ENABLED=false` 跳过缓存；或移除 `api/catalog` 与 `lib/catalog`。

## Validation

- `npm --prefix app run typecheck`：通过（exit 0）。
- `npx eslint src/lib/catalog src/app/api/catalog tests vitest.config.mts scripts/wait-for-redis.mjs`：0 问题。
- `npm --prefix app run lint`：30 problems（11 errors, 19 warnings），与 main 基线完全一致，全部为 `app/src/app/**/page.tsx` 的既有问题；CI 中全量 lint 设为 `continue-on-error`，新模块 lint 阻塞。
- `REDIS_URL=redis://localhost:6390 npm --prefix app test`（docker `redis:7-alpine`，Redis 7.4.8）：5 files / 37 tests passed，连续 6 次一致。
- `REDIS_URL=redis://127.0.0.1:1 npm test`：exit 1，报 `Redis is required to run the test suite … connect ECONNREFUSED`（不 skip）。
- 本机 Redis 8.6.2（默认 6379）同样 37/37 通过，测试前后 `dbsize` 不变。
- `next build` 通过，路由表含 `/api/catalog`、`/api/catalog/[id]`；`next start` 冒烟：basePath 下 200/hit、304、404、Redis 停止 → `X-Cache: bypass`（0.508s）、Redis 恢复 → 自动回到 hit，结构化日志可见。详见 `test-reports/2026-12-30-catalog-cache-test.md`。

## Decisions / Facts（与派发前提不同之处）

- 本机 Homebrew `node@22` 损坏（缺 simdjson dylib），系统默认 Node 25.9.0 不在 vitest 5 的 engines 内；改用 `npx -p node@22.22.2` 取得与 `.node-version` 一致的 Node 运行全部验证。CI 用 `actions/setup-node` + `node-version-file: .node-version`。
- 选择 vitest 4.1.12 而非 5.x：5.x 的 peer `@types/node ^22 || >=24` 与仓库 `@types/node ^20` 冲突。vitest 4 依赖 vite 8，安装时 5 个既有传递依赖被 semver 内升级（见测试报告）。
- `maxRetriesPerRequest: null` 意味着共享客户端断连时命令永不 reject，因此缓存层用 `CATALOG_REDIS_TIMEOUT_MS`（默认 500ms）判定不可用并用 `CATALOG_REDIS_COOLDOWN_MS`（默认 5000ms）熔断；Redis 恢复后由 ioredis 自动重连，无需人工干预（A9 与真实服务器冒烟均验证）。
- CI "等待 Redis 就绪"用 `app/scripts/wait-for-redis.mjs`（循环 PING，等价 `redis-cli ping`）而不是依赖 runner 是否自带 `redis-cli`；service 的 health-cmd 仍为 `redis-cli ping`。
- Redis 侧 TTL = TTL + max-stale，陈旧判定在应用层按 `storedAt` 计算；陈旧年龄 = now − storedAt − TTL。
- 陈旧回退响应的 `Cache-Control` 初版为 `no-store`，按审查意见改为 `no-cache`（可存但每次必须 revalidate，客户端才能带旧表示 ETag 发条件请求）。
- 200/304 的 `Cache-Control: max-age` 初版固定为 TTL，按审查意见改为：命中时剩余新鲜期 `floor(TTL − 年龄)`，刚写回时为完整 TTL。
- ETag 初版按任务原文"优先用 provider 的 version/updatedAt"，按审查意见改为对实际响应字节做 sha1（强 ETag 契约：字节变了 ETag 必须变）；version 只作调试信息。

## Git Status

- 工作树：`/Users/wangchang/orca/workspaces/PolaNews/catalog-cache`，分支 `PolarisW007/catalog-cache`，基于 `origin/main` dd6a399。
- 主工作树（`/Users/wangchang/Desktop/WSYCursorCode/PolaNews`）及其未提交改动未被触碰。
- Commits（均为本地提交，未 push、未开 PR，未 amend 既有提交）：
  - `ebc55c4 feat(catalog): add ebook catalog read API with Redis stale-if-error cache, ETag/304 and CI`
  - `fa7302b docs: record catalog cache commit hash`
  - `455a8db fix(catalog): address review nits on ETag, stale age, Cache-Control, CI and logging`（审查修复）
  - `e07c9a4 docs: record catalog cache review fixes (455a8db) and rerun evidence`
  - 复审确认后的零风险清理提交：`chore(catalog): align comments and docs with body-hash ETag, drop dead updatedAt meta`（哈希见 git log）。

## Release and Rollback

未发布。合入 main 后 CI 自动运行；部署按现有流程重建镜像即可（新增路由无需额外配置，默认即启用缓存）。回滚优先 `CATALOG_CACHE_ENABLED=false`。

## Open Questions for Owner

1. 清理 `app/src/app/**/page.tsx` 的 11 个 lint 历史错误后，把 `ci.yml` 全量 lint 的 `continue-on-error` 去掉。
2. 并发过期时的回源未做请求合并/锁；目录量小暂不处理。
3. `queue/redis.ts` 的共享客户端没有 `error` 监听，Redis 宕机期间 ioredis 会打印 `[ioredis] Unhandled error event`（既有行为，本次未改）。
4. owner 在 main 工作树上有未提交的 `README.md`、`app/README.md` 改动；本次对两个 README 都追加了独立章节（"测试与 CI"），合并时可能有文本冲突。

## Review Fix Round（2026-12-30）

独立只读审查结论 PASS-with-nits，10 项全部接受并修复（无不同意项），提交 `455a8db`（新 commit，未 amend）：

| # | 意见 | 修改文件 |
| --- | --- | --- |
| 1 major | 强 ETag 改为对实际响应字节做 sha1；version/updatedAt 只作调试信息 | `app/src/lib/catalog/etag.ts`、`representation.ts`（`sourceVersion`）、`cache.ts`（条目 `version` 字段、陈旧日志带 version） |
| 2 minor | 陈旧年龄在决定回退那一刻重新计算；新增跨越 max-stale 边界用例 | `app/src/lib/catalog/cache.ts`、`app/tests/catalog/cache-fallback.test.ts`、`app/tests/helpers/catalog.ts`（`fail-after` 模式） |
| 3 minor | 命中时 `max-age = floor(TTL − 年龄)`，最小 0 | `app/src/lib/catalog/respond.ts`、`app/tests/catalog/{cache-fallback,routes}.test.ts`、`app/README.md` |
| 4 minor | `wait-for-redis` 输出屏蔽 REDIS_URL 的密码 | `app/scripts/redis-url.mjs`（新）、`app/scripts/wait-for-redis.mjs`、`app/tests/setup/require-redis.ts`、`app/tests/catalog/wait-for-redis.test.ts`（新） |
| 5 minor | CI 加 `permissions: contents: read` 与 `npm --prefix app run build` | `.github/workflows/ci.yml` |
| 6 minor | logger 调用包 try/catch，logger 抛错不影响 `read()` | `app/src/lib/catalog/cache.ts`（`emit`）、`cache-fallback.test.ts` 新增用例 |
| 7 nit | `spyOn` 在 `afterEach` 统一 `restoreAllMocks` | `app/tests/catalog/{cache-fallback,routes}.test.ts` |
| 8 nit | A8/A9 端口由代理独占（`listen(0)`），移除 `getClosedPort` | `app/tests/helpers/redis.ts`、`cache-fallback.test.ts` |
| 9 nit | A6 改为"2999ms 未落定、3000ms 回退"的非平凡断言 + 真实耗时 < 超时 | `cache-fallback.test.ts` |
| 10 设计 | 陈旧回退 `Cache-Control` 由 `no-store` 改为 `no-cache`；A7 的 503 仍 `no-store` | `app/src/lib/catalog/respond.ts`、`routes.test.ts`（A14）、`app/README.md`、PRD/SDD/需求文档 |

### 重跑证据（Node v22.22.2，docker `redis:7-alpine` 7.4.8 @ localhost:6390）

- `REDIS_URL=redis://localhost:6390 npx -y -p node@22.22.2 npm --prefix app test` → Test Files 6 passed / Tests 42 passed，连续 6 次一致。
- `npx -y -p node@22.22.2 npm --prefix app run typecheck` → 通过。
- scoped eslint（`src/lib/catalog src/app/api/catalog tests vitest.config.mts scripts/wait-for-redis.mjs scripts/redis-url.mjs`）→ 0 问题。
- `REDIS_URL=redis://localhost:6390 npx -y -p node@22.22.2 npm --prefix app run build` → ✓ Compiled successfully，路由表含 `/api/catalog`、`/api/catalog/[id]`。
- 全量 `npm --prefix app run lint` → 仍为 11 errors / 19 warnings，与 main 基线一致（catalog/tests 目录 0 个）。
- `REDIS_URL=redis://127.0.0.1:1 npm test` → exit 1（Redis 不可用不 skip）。
- `next start` 冒烟：ETag = `shasum` 响应体；miss `max-age=60`，约 2.3s（`sleep 2` + curl 开销）后 hit `max-age=57`，304 同；Redis 停止 → bypass 0.505s，恢复 → hit。
- 详见 `test-reports/2026-12-30-catalog-cache-test.md`。

## Cleanup Round（2026-12-30，复审确认 10 项修复真实关闭后）

| # | 清理 | 修改文件 |
| --- | --- | --- |
| 1 | `types.ts` 注释改为：version/updatedAt 是 provider 契约里的版本标记，仅供日志/调试与数据源侧比较，ETag 一律由序列化后的响应体 sha1 生成 | `app/src/lib/catalog/types.ts` |
| 2 | SDD §4 provider 行口径与实现一致 | `architecture/2026-12-30-catalog-cache-sdd.md`（§7.1 一并改为只有 version 记录为 sourceVersion） |
| 3 | 删除死字段 `RepresentationMeta.updatedAt`，同步调用点与测试辅助 | `app/src/lib/catalog/representation.ts`、`runtime.ts`、`app/tests/helpers/catalog.ts` |
| 4 | 补回丢失的空格 | `app/tests/helpers/catalog.ts` |
| 5 | `maskRedisUrl` 补 IPv6 用例（`redis://:secret@[::1]:6379`、`redis://user:secret@[2001:db8::1]:6379/0`） | `app/tests/catalog/wait-for-redis.test.ts` |
| 6 | 测试报告冒烟 max-age=57/58 与公式值差 1 的原因说明（sleep + curl 开销后向下取整） | `test-reports/2026-12-30-catalog-cache-test.md`、本 devlog 冒烟一行 |

重跑证据：`npm --prefix app test` 6 文件 43 用例通过（+1 IPv6 用例，连续 3 次一致）；`typecheck` 通过；scoped eslint（含 `scripts/*.mjs`）0 问题；全量 lint 仍为 11 个历史错误；`npm --prefix app run build` 通过。
