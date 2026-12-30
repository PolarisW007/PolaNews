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
- 陈旧回退响应的 `Cache-Control` 为 `no-store`（任务未规定，避免下游继续缓存已过期的值）。
- 200/304 的 `Cache-Control: max-age` 按任务约定固定为 TTL（未按剩余新鲜期递减）。

## Git Status

- 工作树：`/Users/wangchang/orca/workspaces/PolaNews/catalog-cache`，分支 `PolarisW007/catalog-cache`，基于 `origin/main` dd6a399。
- 主工作树（`/Users/wangchang/Desktop/WSYCursorCode/PolaNews`）及其未提交改动未被触碰。
- Commit：`ebc55c4 feat(catalog): add ebook catalog read API with Redis stale-if-error cache, ETag/304 and CI`（本地提交，未 push、未开 PR；哈希记录提交为紧随其后的 docs 提交）。

## Release and Rollback

未发布。合入 main 后 CI 自动运行；部署按现有流程重建镜像即可（新增路由无需额外配置，默认即启用缓存）。回滚优先 `CATALOG_CACHE_ENABLED=false`。

## Open Questions for Owner

1. 清理 `app/src/app/**/page.tsx` 的 11 个 lint 历史错误后，把 `ci.yml` 全量 lint 的 `continue-on-error` 去掉。
2. `Cache-Control: max-age` 是否改为剩余新鲜期（`TTL − 年龄`）而非固定 TTL。
3. 并发过期时的回源未做请求合并/锁；目录量小暂不处理。
4. `queue/redis.ts` 的共享客户端没有 `error` 监听，Redis 宕机期间 ioredis 会打印 `[ioredis] Unhandled error event`（既有行为，本次未改）。
5. owner 在 main 工作树上有未提交的 `README.md`、`app/README.md` 改动；本次对两个 README 都追加了独立章节（"测试与 CI"），合并时可能有文本冲突。
