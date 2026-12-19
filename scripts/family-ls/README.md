# GFA 子号检测（Apple Silicon）

本机 FAMILY_AUTO_CHECKS=true 时，新导入的子号取得 RT 后、确认入组后会自动实测。每 5 秒只取一条到期事件，无历史补测。未授权的事件保留到 RT 保存，等待期间同一账号的导入与入组事件合并。代理或组件错误会保留原记录并暂停后续检测两分钟，失败的实测请手动重试。

本机使用 Antigravity IDE 2.5.5 的独立 Language Server。桌面应用 2.41.1 内的同名组件缺少这里需要的扩展授权模式。IDE 2.10.0 的安装包没有包含这个扩展。安装不修改桌面应用。

在仓库根目录安装好工作区依赖，使用 Node 22.22 或更高版本。挂载经过校验的官方 IDE 安装包后，运行以下命令。安装脚本校验组件签名并复制到当前用户的 Application Support 目录，注册仅监听本机回环的用户登录服务。脚本路径或 Node 版本路径变动后需重新运行安装脚本。

```sh
scripts/family-ls/install.sh "/Volumes/Antigravity IDE/Antigravity IDE.app"
docker exec -i gfa-local-server node < scripts/family-ls/smoke.cjs
```

第二条命令通过容器验证本地 HTTPS、扩展回调、空会话的建立和删除，并单独测试代理隧道。不会使用子号授权或发送消息。返回的 auth 表示组件订阅了授权事件，不能证明任何子号可用。

- 服务器优先使用 GFA_PROXY_URL 校验 Google 身份，未配置时使用 GLOBAL_PROXY_URL。官方 Language Server 通过同一代理查询可用模型并发送测试消息。支持 HTTP、HTTPS、SOCKS5 和 SOCKS5H。每次检测仅向本机辅助进程提供短期授权、模型名称、过期时间和代理配置。辅助进程只接受一个并发检测。
- 组件在临时目录运行。macOS 沙盒将其出站 IP 连接限制在本次扩展回调与代理端口。每个账号仅提交一条固定测试消息，组件本身可能执行多次上游请求。代理或组件不可用时停止，不回退到直接生成。
- 私钥位于 ~/Library/Application Support/GFA-LS，容器通过只限当前用户读取的 family-ls.json 获取本地证书和随机认证信息。不要提交或分享这些文件。证书一年有效，临近到期或过期时重新运行 scripts/family-ls/install.sh 即可更新。
- 关闭本机辅助服务时，等检测结束后执行下面的命令。停用后主动检测将不可用。

```sh
launchctl bootout "gui/$(id -u)/local.gfa.family-ls"
rm -f ~/Library/LaunchAgents/local.gfa.family-ls.plist ~/.config/gfa-local/family-ls.json
```

## 本机家庭组代理

本机 Docker Compose 的 server 和 worker 从 `~/.config/gfa-local/family-proxy.env` 读取同一项配置。自定义数据目录时使用 `GFA_DATA_DIR` 指向的目录。文件权限设为 600，内容为一行 `GFA_PROXY_URL=socks5h://user:password@host:port`，不加引号，用户名和密码中的特殊字符需要 URL 编码。请勿将真实凭据提交到仓库。

修改文件后，在 GFA 根目录运行以下命令使两个容器重新读取配置。切换前请先确认没有任务运行。

```sh
docker compose -p gfa -f docker-compose.local.yml up -d --no-deps --force-recreate server worker
docker exec -i gfa-local-server node < scripts/family-ls/smoke.cjs
```

家庭组临时浏览器、手动授权窗口、OAuth、子号检测和任务中心代理检查使用该配置。原有 AdsPower 模板保持不变。未设置 GFA_PROXY_URL 时临时浏览器拒绝启动。逻辑窗口数由 GFA_BROWSER_CONCURRENCY 控制，默认 5。Worker 和手动授权共用这些窗口，使用 macOS 桌面环境。账号单独配置的租赁代理和本机管理连接不受影响。

## 常用母号登录环境

Worker 在执行母号家庭组任务时，按页面使用的同一规则判断是否常用。符合条件时按需分配独立的 `GFA-mother-` 环境，任务结束只关闭窗口。再次使用前核对环境名称、ID、当前 Google 账号邮箱。Redis 保存绑定，网站数据由本机 AdsPower 环境保存。请保护这些环境，不要共享、改名或手动切换到其他账号。

专属环境不会进入临时环境回收队列。母号不再常用后停止复用，保留已建环境。账号或邮箱变化后不会把原环境交给别的账号。名额不足时，已有专属环境仍可按绑定复用，新分配则优先保留与逻辑窗口数相同的临时名额。Google 要求重新登录或人工验证时，按页面提示完成验证。

子号、独立 OAuth 授权、批量二验等仍采用隔离的临时环境。不要通过删除 Redis 绑定来退出 Google，删除绑定不会清除 AdsPower 中的登录状态。
