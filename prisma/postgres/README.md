# 本机家庭组服务

本机 Compose 使用 PostgreSQL 18 和 Redis。PostgreSQL 只在容器网络内开放。服务端和 Worker 使用同一份正式迁移。

## 配置

在 `~/.config/gfa-local` 或指定的 `GFA_DATA_DIR` 中保存权限为 0600 的 `postgres.env`。设置 `POSTGRES_PASSWORD` 为随机十六进制密码，并将 `DATABASE_URL` 设为 `postgresql://gfa:<同一密码>@postgres:5432/family`。宿主机开发库和本机控制台分开配置。

## 首次启动与升级

在项目根目录运行 `docker compose -f docker-compose.local.yml build server`。空库无需手工标记基线。运行 `docker compose -f docker-compose.local.yml up -d --no-build`，迁移服务完成后才会启动业务服务。迁移失败时检查 migrate 日志，不要跳过迁移。

## 从历史 SQLite 导入

仅用于空目标库。启动 postgres，执行 `python3 scripts/migrate-family-postgres.py` 预演。确认源库完整、目标库为空且队列空闲，停止 web、server、worker，再加 `--apply` 导入。脚本备份 SQLite，验证行数、内容和外键，提交的结构是初始基线。确认 `baseline.sql` 与初始迁移逐字节相同，并在副本演练成功后，仅对该导入库执行一次下列命令。

```sh
docker compose -f docker-compose.local.yml run --rm --no-deps migrate pnpm prisma migrate resolve --applied 20261216000000_baseline
docker compose -f docker-compose.local.yml run --rm --no-deps migrate
```

## 从已有归档恢复

恢复先用独立实例和空库运行 `pg_restore -e -U gfa -d <空库> <归档文件>`，检查迁移表、家庭组、成员和任务。只在验证完成、停止所有写入且已保留当前库及队列时切换。禁止对现有家庭库直接覆盖恢复。代码回退使用上一个兼容 PostgreSQL 的镜像，保留新增字段和备份。

## 运行策略

控制台任务中心的运行状态显示 Worker 心跳、全局浏览器池、队列积压和代理检测。每 120 秒检测全局代理，连续失败两次暂缓新家庭组任务，成功后恢复。检测服务中断时暂停标记最多保留 5 分钟。队列每分钟核对一次，跳过刚提交的 90 秒。无队列记录的执行中任务有 15 分钟保护期。无法确认是否写入 Google 的任务需人工核对。迁移、替换及受管进组可从任务详情继续，恢复前重新读取实际家庭关系。取消无法撤回已提交的操作。

### 更新本机服务

运行 `bash scripts/deploy-family-local.sh`。构建完成后 Worker 停止领取新任务，等待已领取任务结束，再应用迁移并更新服务。不要用短超时强制替换正在工作的容器。

本机 Compose 的 `ADSPOWER_PROFILE_LIMIT` 默认为 12，按 AdsPower 账户实际环境上限调整。并发还受模板数和实时剩余环境数限制。Redis 保存创建前的唯一环境名、原窗口锁和人工保留标记。重启及每分钟巡检时，只回收原锁失效且身份匹配的临时环境。未登记、改名及人工保留的环境需要单独核实。
