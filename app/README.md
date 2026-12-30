# PolaNews - 全球资讯 AI 聚合阅读平台

PolaNews（一念三千）是一个基于 AI 驱动的全球新闻 RSS 聚合阅读平台，支持多语言翻译、智能摘要、每日播报等功能。

## 功能特性

- **RSS 聚合**：内置 38+ 全球优质新闻源（BBC、CNN、TechCrunch、Hacker News 等），支持自定义添加、OPML 导入/导出
- **AI 智能摘要**：基于 LLM 对文章进行自动摘要，支持中/英/日三语
- **多语言翻译**：文章标题/摘要自动翻译，全文中英对照阅读
- **AI 自动分类**：自动识别文章话题、地区、重要性、情感倾向
- **每日 Digest**：AI 生成每日新闻摘要，定时推送（08:00 / 20:00）
- **新闻播报**：AI 生成口语化播报脚本
- **社交分享**：一键生成小红书/朋友圈风格文案
- **个人管理**：收藏、稍后阅读、阅读历史、订阅管理
- **用户系统**：注册登录、JWT 认证、个性化偏好设置

## 技术栈

| 层级 | 技术 |
|------|------|
| 前端 | Next.js 16, React 19, TypeScript, Tailwind CSS |
| 后端 | Next.js API Routes (App Router) |
| 数据库 | SQLite (better-sqlite3, WAL mode) |
| 认证 | bcryptjs + JWT |
| RSS | rss-parser |
| AI | OpenAI 兼容 API (gpt-4o-mini) |
| 定时任务 | node-cron |
| 部署 | Docker (standalone output) |

## 快速开始

### 环境要求

- Node.js >= 18
- npm >= 9

### 安装

```bash
git clone https://github.com/PolarisW007/PolaNews.git
cd PolaNews
npm install
```

### 配置

创建 `.env.local` 文件：

```env
# LLM API 配置（可选，不配置则使用 Mock 模式）
LLM_API_KEY=your-api-key
LLM_API_BASE=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini

# JWT 密钥（生产环境请修改）
JWT_SECRET=your-secret-key
```

### 运行

```bash
# 开发模式
npm run dev

# 构建生产版本
npm run build
npm start
```

访问 http://localhost:3000

### CLI 调用

服务可以通过内置 CLI 给其他应用调用。CLI 默认连接 `http://localhost:3000/polanews`，输出稳定 JSON 到 stdout，适合脚本、Agent、自动化任务消费。

```bash
# 查看帮助
node ./bin/polanews.mjs help

# 配置线上或本地服务地址
node ./bin/polanews.mjs config set --base-url http://aipd.me/polanews

# 登录并保存 token（需要调用收藏、添加订阅等认证接口时使用）
node ./bin/polanews.mjs login --email user@example.com --password '***' --save

# 常用能力
node ./bin/polanews.mjs articles list --limit 10 --category tech
node ./bin/polanews.mjs articles get <articleId>
node ./bin/polanews.mjs articles summarize <articleId> --lang zh
node ./bin/polanews.mjs feeds fetch
node ./bin/polanews.mjs digests latest --lang zh
node ./bin/polanews.mjs broadcasts generate --lang zh --voice longshu_v3
node ./bin/polanews.mjs shares generate --platform xiaohongshu --article-id <articleId>

# 任意 API 桥接
node ./bin/polanews.mjs api GET /api/articles --query limit=5
node ./bin/polanews.mjs api POST /api/broadcast/generate --data '{"lang":"zh"}'
```

也可以在 `app/` 下执行 `npm link` 后直接使用全局命令 `polanews ...`，或用 `npm --silent run cli -- ...` 调试。环境变量 `POLANEWS_BASE_URL`、`POLANEWS_TOKEN`、`POLANEWS_CONFIG` 会覆盖本地配置文件。

### Docker 部署

```bash
docker build -t polanews .
docker run -p 3000:3000 -v $(pwd)/data:/app/data polanews
```

## 测试与 CI

测试基于 [Vitest](https://vitest.dev)，其中目录缓存相关用例需要连接**真实 Redis**；Redis 不可用时测试会直接失败，不会跳过。Redis 镜像与 CI、docker-compose 保持一致：`redis:7-alpine`。

### 本地运行测试

```bash
# 1. 安装 app/ 依赖并启动 Redis（与 CI 的 services.redis 同镜像同版本；6379 被占用时可改成 -p 6390:6379）
npm ci --prefix app
docker run -d --name polanews-redis-test -p 6379:6379 redis:7-alpine

# 2. 跑全部测试（在仓库根目录执行；REDIS_URL 默认 redis://localhost:6379）
npm --prefix app test
# 端口不同时：REDIS_URL=redis://localhost:6390 npm --prefix app test

# 3. 跑完后清理
docker rm -f polanews-redis-test
```

| 命令（仓库根目录） | 说明 |
|------|------|
| `npm run lint` | ESLint（全量，当前有历史错误，见下文 CI 说明） |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | `vitest run`，测试文件在 `app/tests/` |
| `npm --prefix app run wait:redis` | 循环 PING 等待 Redis 就绪（CI 用；输出会屏蔽 REDIS_URL 里的密码） |

测试只会向 Redis 写入 `polanews:test:catalog:*` 前缀的 key，并在结束时清理，不影响本地已有的队列/缓存数据。

### CI

`.github/workflows/ci.yml` 在 push / pull_request 到 `main` 时触发（`permissions: contents: read`）：job 级 `services.redis`（`redis:7-alpine`，health-cmd `redis-cli ping`），步骤为安装依赖 → lint → 类型检查 → 等待 Redis 就绪 → `vitest run` → `next build`。

注意：全量 lint 目前因 `app/src/app/**/page.tsx` 的历史错误设为非阻塞（`continue-on-error`），目录模块与测试目录的 lint 是阻塞的；历史错误清理后应把全量 lint 改回阻塞。

### 目录读接口与缓存配置

`GET /polanews/api/catalog`（列表）、`GET /polanews/api/catalog/[id]`（详情）通过 Redis 做读缓存，支持过期回退与 ETag/304。响应头：`X-Cache: hit | miss | stale | bypass | error`、`ETag`（对实际响应字节做 sha1 的强 ETag；provider 的 version 只作调试信息）、`Cache-Control`，陈旧回退时额外带 `Warning: 110`。

`Cache-Control` 规则：刚从数据源写回的 200 为 `public, max-age=<TTL>`；命中缓存时为 `public, max-age=<剩余新鲜期>`（TTL − 已过时长，向下取整，最小 0）；陈旧回退的 200/304 为 `no-cache`（允许保存但每次必须 revalidate，所以客户端可以带旧表示的 ETag 发条件请求）；陈旧年龄超过 max-stale 的 503 与 404 为 `no-store`。

| 环境变量 | 默认 | 说明 |
|----------|------|------|
| `REDIS_URL` | `redis://localhost:6379` | 复用 `queue/redis.ts` 的客户端 |
| `CATALOG_CACHE_ENABLED` | `true` | 设为 `false` 跳过缓存（回滚开关） |
| `CATALOG_CACHE_TTL_SECONDS` | `300` | 新鲜期；也是刚写回时 `Cache-Control: max-age` 的值 |
| `CATALOG_CACHE_MAX_STALE_SECONDS` | `3600` | 数据源失败时允许返回旧值的最长陈旧年龄（按回退那一刻计算，包含数据源耗时） |
| `CATALOG_SOURCE_TIMEOUT_MS` | `3000` | 数据源超时 |
| `CATALOG_REDIS_TIMEOUT_MS` | `500` | 单次 Redis 操作超时；共享客户端断连时命令不会 reject，靠它判定 Redis 不可用 |
| `CATALOG_REDIS_COOLDOWN_MS` | `5000` | Redis 失败后的熔断时长 |
| `CATALOG_CACHE_KEY_PREFIX` | `polanews:catalog:v1:` | Redis key 前缀 |

数据源实现 `CatalogProvider`（`src/lib/catalog/types.ts`），默认是内存样例数据（`src/lib/catalog/provider.ts`），接入数据库时替换 `src/lib/catalog/runtime.ts` 中的 provider 即可。

## 项目结构

```
src/
├── app/                    # Next.js App Router
│   ├── api/               # REST API 路由
│   │   ├── auth/          # 认证（登录/注册）
│   │   ├── articles/      # 文章 CRUD / 搜索 / AI 摘要 / 翻译
│   │   ├── feeds/         # RSS 源管理
│   │   ├── subscriptions/ # 用户订阅（含 OPML 导入/导出）
│   │   ├── digests/       # 每日摘要
│   │   ├── broadcast/     # 新闻播报
│   │   ├── catalog/       # 电子书目录读接口（列表 / 详情，Redis 缓存 + ETag）
│   │   ├── share/         # 社交分享
│   │   └── ...
│   ├── article/[id]/      # 文章详情页
│   ├── digest/            # 摘要页
│   ├── broadcast/         # 播报页
│   └── ...                # 其他页面
├── components/
│   ├── layout/            # 布局组件
│   └── ui/                # UI 组件（Toast 等）
├── lib/
│   ├── ai/llm.ts          # LLM 调用封装
│   ├── catalog/           # 目录数据源、缓存回退、ETag 与响应组装
│   ├── db/schema.ts       # 数据库 Schema
│   ├── db/helpers.ts      # 查询辅助函数
│   ├── rss/engine.ts      # RSS 抓取引擎
│   ├── rss/scheduler.ts   # 定时任务
│   ├── rss/presets.ts     # 预置 RSS 源
│   ├── services/digest.ts # Digest 生成服务
│   ├── auth.ts            # 认证工具
│   ├── api-client.ts      # 前端 API 客户端
│   └── types.ts           # TypeScript 类型定义
└── instrumentation.ts     # Next.js Instrumentation（启动定时任务）

# app/ 下的测试相关
tests/                     # Vitest 测试（catalog/ 用例 + helpers/ + setup/require-redis.ts）
vitest.config.mts         # Vitest 配置（'@' 别名、globalSetup 要求 Redis 可用）
```

## License

MIT
