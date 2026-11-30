# Google 自动登录与取令牌

入口：管理后台 → 产品账户 → 共享 → **Google 取令牌**（默认 `/console/google-tokens`）。仅 ADMIN、OPERATIONS 和 SUPER_ADMIN 可调用，且需要 `agent_service` 权限。

## 使用流程

1. 启动 Redis、API、Worker 和 AdsPower，配置 `ADSPOWER_HOST`、`ADSPOWER_API_KEY`、`ADSPOWER_POOL_IDS`。API 与 Worker 使用相同、至少 32 字符的 `JWT_SECRET`。
2. 选择授权配置，输入 Google 邮箱、密码。已有该账号登录态时可留空密码，并指定对应的 AdsPower Profile ID。恢复邮箱、TOTP 密钥和浏览器 ID 均可选。
3. 点击“登录并获取 token”。系统分配浏览器，登录、处理可自动完成的验证、完成 OAuth 授权，并从 Google userinfo 核验实际邮箱。
4. 查看任务日志。登录遇到人工验证会等待最多 3 分钟，授权页另有最多 4 分钟的等待期；在对应 AdsPower 窗口完成验证后，等待期内继续。任务进入 MANUAL_REVIEW 后已停止，处理并关闭浏览器后重新发起。
5. 成功后复制 access token，查看到期时间；Google 返回 refresh token 时可点击“刷新 token”，无需再次打开浏览器。页面刷新可凭当前标签页保存的任务 ID 恢复结果。

## 授权配置与兼容性

- **Antigravity**：复用项目的 `ROSETTA_CLIENT_ID` / `ROSETTA_CLIENT_SECRET` 和现有默认客户端，授权 `openid email profile cloud-platform`。独立取令牌不会导入账号池，也不执行 Cloud Code 资格探测。
- **自定义 Google OAuth**：设置 `.env.example` 中的 `GOOGLE_TOKEN_CLIENT_ID`、可选 `GOOGLE_TOKEN_CLIENT_SECRET`、`GOOGLE_TOKEN_REDIRECT_URI` 和 `GOOGLE_TOKEN_SCOPES`。回调必须为无查询参数的本机 HTTP loopback URL，并与客户端注册配置匹配；支持自有桌面客户端和支持相应 loopback 配置的客户端。配置在 API 侧读取，并随任务传给 Worker。
- 两种方式都采用随机 state 和 PKCE S256，授权码只从精确匹配的回调地址接收。仅接受邮箱已验证且与输入邮箱一致的 token。
- `access token` 只拥有该客户端获准的 scope，不能当成任意 Google 服务的通用凭证。截图所示哈基米网站的授权客户端、委托授权和回调形式与本流程不同，**该网站会员充值兼容性尚未验证**。这里交付的是独立 Google OAuth 取令牌流程，不创建充值订单。
- 默认不自动定时刷新；由操作员按需刷新。Google 撤销授权、refresh token 到期或客户端发生变更时，需要重新授权。

## 数据与访问

登录密码、TOTP、OAuth client secret 只随受保护的控制台请求进入 Redis 任务，成功或失败后删除队列 job；不写入 Task.payload。Google token 使用从 `JWT_SECRET` 派生的 AES-256-GCM 密钥加密，并以 task ID 作为附加认证数据，写入现有 Task 表。更换 JWT_SECRET 后旧结果无法解密，需要重新授权。无新增数据库迁移。

浏览器端仅在 sessionStorage 保存任务 ID，不保存密码或 token；token 默认遮挡，复制和显示均由操作员触发。取令牌接口返回 `Cache-Control: no-store`。原有公开 automation 状态接口无法读取此类任务。普通任务列表最多看到密文，不能读到明文 token。结果保存在任务记录中，沿用项目的数据库备份和访问控制策略。

## HTTP 接口

所有接口都位于 `/api/console/google-tokens`，要求控制台 JWT/cookie、上述角色及权限。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/config` | 返回可选授权配置、scope 和可用状态，不返回 client secret |
| POST | `/start` | `{email,password,oauthProfile,recoveryEmail?,totpSecret?,profileId?}`；返回 `{taskId,status,email,reused}` |
| GET | `/:taskId` | 返回 status、邮箱、浏览器、日志；SUCCESS 时返回 result |
| POST | `/:taskId/refresh` | 使用该任务的 refresh token 刷新，返回更新后的任务结果 |

`oauthProfile` 为 `antigravity` 或 `custom`。同一邮箱已有 PENDING/RUNNING 任务时，相同配置返回原任务；不同客户端、scope 或指定浏览器返回 400。

result 包含 `access_token`、`refresh_token`（可能为空）、`token_type`、`expires_in`、`obtained_at`、`expires_at`（后三个时间戳中的 obtained_at/expires_at 单位为毫秒）、`email`、`client_id`、`scope`、`profile`。

常见错误：401 未登录；403 角色或权限不足；404 任务不存在或非本流程任务；400 配置错误、邮箱不符、授权撤销或不可刷新；503 队列或加密配置不可用。入队失败会将任务标为 FAILED_FINAL。外部网络故障保留旧 token，允许重试刷新。

## 发布

提交推送后，在部署机器拉取代码并按 `gfa-service-ops` 的常规服务更新流程重启；仅 Web/API/Worker 变化，无需发布 Wails 客户端。正式使用前，以有权管理的测试 Google 账号完成一次真实授权验收。静态检查、模拟 Google 响应的测试不能证明真实账号风控、第三方客户端或充值网站兼容性。
