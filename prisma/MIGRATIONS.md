# PostgreSQL 迁移

GFA 的 Prisma 客户端、控制台、家庭组 Worker 和家庭组测试默认使用 PostgreSQL。历史 SQLite 迁移留在 `prisma/sqlite-archive`，仅供核对旧数据。请勿将其应用到 PostgreSQL。

## 开发

1. 在独立的 PostgreSQL 实例创建开发库 `gfa_dev` 和有建表权限的开发角色。将连接 URL 写入本地忽略的 `.env` 的 `DATABASE_URL`，避免与生产库共用。开发 Redis 也应独立。
2. 执行 `pnpm install --frozen-lockfile`、`pnpm db:generate` 和 `pnpm db:migrate`。仅在开发库运行 `pnpm db:seed`。
3. 修改 schema 后在开发库执行 `pnpm db:migrate:dev --name change_name`，审核生成的 SQL，保留预占、释放空位的触发器以及部分唯一索引。Prisma 的 schema 不表达这些约束，不能用 db push 替代迁移。
4. `pnpm test:family` 会使用一次性 PostgreSQL 和 Redis 容器。需要 Docker 和 Playwright Chromium，已安装 Chrome 的机器可用 `GFA_TEST_BROWSER_CHANNEL=chrome pnpm test:family`。该命令会重建测试数据，只能使用隔离测试库。

## 部署

新库直接执行 `pnpm db:migrate`。基线为 `20261216000000_baseline`。已经通过旧导入工具建立的同构 PostgreSQL 库需要先验证基线，具体见 [本机切换与恢复](postgres/README.md)。已有库不要执行 reset。更新前后使用 `pnpm db:migrate:status` 核对迁移状态。
