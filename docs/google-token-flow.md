# Google RT 验证与独立 OAuth

入口：管理后台 → 产品账户 → 共享 → **Google 取令牌**（默认 `/console/google-tokens`）。仅 ADMIN、OPERATIONS 和 SUPER_ADMIN 可调用，且需要 `agent_service` 权限。

目标上号/付款 AK、RT 的当前阻点、Stack Overflow / X 补充检索和原生协议差异，见 [2026-11-30 调研记录](google-token-research-2026-11-30.md)。普通 OAuth 的成功结果不代表目标用途已完成。

## 本机已打开环境的 AK/RT 验证

`pnpm google:tokens:local` 可直接连接本机 AdsPower 中手动打开的指定环境，不依赖 Redis、API、Worker 或 Web 进程。AdsPower 套餐可能限制保存环境列表与自动启动 API；本命令使用 `local-active` 查找已打开的环境。2026-11-30 的本机实测中，免费账户可使用该接口及返回的调试接口，但套餐行为仍以实际返回为准。

先构建 `@gfa/shared` 和 `@gfa/server`，在忽略的 `.env.local` 中配置本机信息，原服务器 `.env` 不用修改：

```dotenv
ADSPOWER_HOST="http://127.0.0.1:50325"
ADSPOWER_API_KEY="填写本机密钥"
GOOGLE_RT_TEST_PROFILE_ID="填写测试环境 ID"
GOOGLE_RT_TEST_EMAIL="owner@gmail.com"
GOOGLE_RT_LOCAL_PROFILE="antigravity"
```

1. 在 AdsPower 手动打开该环境，运行 `pnpm google:tokens:local --inspect` 验证连接。
2. 运行 `pnpm google:tokens:local`，在新标签完成 Google 授权；默认等待 180 秒，可用 `--wait-ms` 设置 1000–300000 毫秒。已有网页会话与其他标签保留。
3. 命令先交换授权码，核验邮箱，再用真实 RT 续取一次 AK 并再次核验。仅通过后才在忽略的 `data/google-token-exports/google-oauth-*/` 目录保存 `refresh-tokens.json`（下文三字段数组）及 `token-pair.json`（AK、RT、客户端、实际权限、有效期和验证时间）。文件包含明文凭证；控制台只显示状态、实际权限与文件路径。不要分享或提交这些文件。

默认复用项目的 Antigravity 桌面客户端，**只申请 `openid email profile`，不申请 Cloud 权限**。也可以设置 `GOOGLE_RT_LOCAL_PROFILE="custom"`，使用已有 `GOOGLE_TOKEN_CLIENT_ID` / `GOOGLE_TOKEN_CLIENT_SECRET` / `GOOGLE_TOKEN_REDIRECT_URI` / `GOOGLE_TOKEN_SCOPES` 自有配置。自定义回调须为注册匹配的本机 HTTP loopback 地址。授权请求使用随机 state、PKCE S256 和 offline access；回调只接收本任务主页面的精确地址。

2026-11-30 已使用获授权的真实单账号完成普通 OAuth 交换、Google 邮箱核验、RT 续取与上述 JSON 导出。实得权限为 `userinfo.email`、`userinfo.profile` 与 `openid`。同一次验证中，当前 AdsPower 的浏览器账号一致性为 `None`；向项目现有客户端申请 `OAuthLogin` 被 Google 以 `invalid_scope` 拒绝。**普通 OAuth 成功不代表获得浏览器上号或付款凭证**，这两项仍未通过验证，也不会通过 Chrome RT 的专用导出接口冒充成功。原生委托回调的另一次探索返回 `invalid_request`，未纳入可用流程。

## Chrome RT 单账号验证版

页面默认选择 **Chrome RT 验证**，目标是取得标准 `refresh_token`，用于后续账号上号验证。依据为 Chromium 的 DICE 浏览器账号登录流程，源码参考 `google_apis/gaia/gaia_auth_fetcher.cc` 和 `chrome/browser/signin/dice_response_handler.cc`。源码快照为 `cdfc824160ef2fe0c0be27229ebcb3933d1d062a`。

本版本已经实现捕获、交换、身份核验、续取核验和导出，但尚未通过真实 Google 账号 / AdsPower 验收。Google 网页登录不一定触发浏览器账号登录授权；内核不支持、客户端不匹配或 RT 有设备绑定时，不会伪造成功结果。

### 当前电脑运行

1. 打开 AdsPower 并启用本地 API；启动项目所需 Redis、API、Worker 和 Web。指定你要测试的 AdsPower Profile ID，填写获授权账号的邮箱。已有登录态时密码可留空。
2. 未设置 `GOOGLE_CHROME_CLIENT_ID` 和 `GOOGLE_CHROME_CLIENT_SECRET` 时，按钮为“检测浏览器 RT 支持”。此模式只检查来自 Google 的浏览器登录响应，不交换授权码，不生成 RT。诊断完成后若检测到实际客户端，会在任务状态中显示该公开客户端 ID。
3. 交换模式需要配置与浏览器实际使用且有权使用的 OAuth 客户端 ID/secret，配置在 API 读取并传给 Worker。此仓库不提供浏览器厂商的客户端密钥；普通自建 OAuth、Antigravity 客户端不能直接替代。两项须同时填写，不能只配一项。
4. 配置完成后点击“登录并获取 RT”。监听在 Google 登录之前启用；网页登录完成后另等待最多 60 秒，供浏览器账号登录授权完成。指定 Profile 的会话会保留，遇到安全验证在 AdsPower 窗口处理。
5. 只接受 Google 主页面上下文中、账号邮箱匹配且实际客户端匹配的 DICE 授权。验证版不处理多账号混合响应或 mTLS 登录。尝试交换的授权码由本任务接管，不再交给 Chrome 原生交换器重复使用；响应中的 cookie 与页面内容保留，这一步不会为浏览器配置原生 Chrome 同步账号。
6. Google 返回 RT/AT 后，通过 Google tokeninfo 核对账号 ID、客户端、OAuthLogin scope 与有效期；再实际用 RT 续取一次 AT，并再次核验。只有全部通过才记为 SUCCESS。已检测到绑定约束的 RT 不会导出。
7. 点击“导出 RT JSON”，下载 `google-refresh-tokens.json`。`aux_email` 来自输入的恢复邮箱；未填写时是字符串 `"null"`。下载文件包含明文 RT。页面不将 token 写入浏览器存储。

```json
[
  {
    "email": "owner@gmail.com",
    "refresh_token": "1//example",
    "aux_email": "null"
  }
]
```

**RT 已能续取 AT 与能在目标工具上号是两项验收。** 页面始终将后者标为“待目标工具验证”，不会因取得 RT 就宣称上号成功。本版本不提交支付。

常见诊断：`DICE_NOT_OBSERVED` / `DICE_NO_CODE` 表示未取得浏览器授权码；`DICE_CONFIG_REQUIRED` 表示需要配置实际浏览器客户端；`DICE_CLIENT_MISMATCH` 表示配置不匹配；`RT_BOUND_TO_KEY` 表示不支持的绑定凭证；`DICE_RESPONSE_RESUME_FAILED` 表示内核无法继续响应。此类结果进入 MANUAL_REVIEW 并保留窗口，无 RT 可导出。普通 Google 交换或续取失败进入 FAILED_FINAL。

协议集成测试可在已安装 Chrome 的机器运行（PowerShell）：`$env:GFA_CHROME_PROTOCOL_TEST='1'; pnpm --filter @gfa/worker exec vitest run src/__tests__/google-chrome-dice.integration.spec.ts`。它用真实 CDP 验证响应接管、继续、cookie 保留与授权头移除；所有 Google 网页和 token 响应均为本地合成，不是 Google 账号验收。

## 原有普通 OAuth 使用流程

1. 启动 Redis、API、Worker 和 AdsPower，配置 `ADSPOWER_HOST`、`ADSPOWER_API_KEY`、`ADSPOWER_POOL_IDS`。API 与 Worker 使用相同、至少 32 字符的 `JWT_SECRET`。
2. 选择授权配置，输入 Google 邮箱、密码。已有该账号登录态时可留空密码，并指定对应的 AdsPower Profile ID。恢复邮箱、TOTP 密钥和浏览器 ID 均可选。
3. 点击“登录并获取 token”。系统分配浏览器，登录、处理可自动完成的验证、完成 OAuth 授权，并从 Google userinfo 核验实际邮箱。
4. 查看任务日志。登录遇到人工验证会等待最多 3 分钟，授权页另有最多 4 分钟的等待期；在对应 AdsPower 窗口完成验证后，等待期内继续。任务进入 MANUAL_REVIEW 后已停止，处理并关闭浏览器后重新发起。
5. 成功后复制 access token，查看到期时间；Google 返回 refresh token 时可点击“刷新 token”，无需再次打开浏览器。页面刷新可凭当前标签页保存的任务 ID 恢复结果。

## 授权配置与兼容性

- **Antigravity**：复用项目的 `ROSETTA_CLIENT_ID` / `ROSETTA_CLIENT_SECRET` 和现有默认客户端，授权 `openid email profile cloud-platform`。独立取令牌不会导入账号池，也不执行 Cloud Code 资格探测。
- **自定义 Google OAuth**：设置 `.env.example` 中的 `GOOGLE_TOKEN_CLIENT_ID`、可选 `GOOGLE_TOKEN_CLIENT_SECRET`、`GOOGLE_TOKEN_REDIRECT_URI` 和 `GOOGLE_TOKEN_SCOPES`。回调必须为无查询参数的本机 HTTP loopback URL，并与客户端注册配置匹配；支持自有桌面客户端和支持相应 loopback 配置的客户端。配置在 API 侧读取，并随任务传给 Worker。
- 上述两种普通 OAuth 方式都采用随机 state 和 PKCE S256，授权码只从精确匹配的回调地址接收。仅接受邮箱已验证且与输入邮箱一致的 token。Chrome RT 模式使用浏览器协议自己的授权响应及账号/客户端校验，不复用普通 OAuth 回调。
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
| POST | `/export` | `{taskIds:[...]}`；最多 100 个不重复任务，只导出已成功并通过续取核验的 Chrome RT，返回用户要求的 JSON 数组 |
| GET | `/:taskId` | 返回 status、邮箱、浏览器、日志；SUCCESS 时返回 result |
| POST | `/:taskId/refresh` | 使用该任务的 refresh token 刷新，返回更新后的任务结果 |

`oauthProfile` 为 `chrome-dice`、`antigravity` 或 `custom`。同一邮箱已有 PENDING/RUNNING 任务时，相同配置返回原任务；不同客户端、scope 或指定浏览器返回 400。批量导出任一任务不合格时整体拒绝；同一邮箱不能导出多个任务。当前页面提供单账号导出，接口支持多账号已完成任务的合并导出。

result 包含 `access_token`、`refresh_token`（可能为空）、`token_type`、`expires_in`、`obtained_at`、`expires_at`（后三个时间戳中的 obtained_at/expires_at 单位为毫秒）、`email`、`client_id`、`scope`、`profile`。

Chrome RT 成功结果必须有非空 RT，另包含 `account_id`、`refresh_verified_at`（续取核验时间，毫秒）、`login_status:"not_tested"` 与 `aux_email`。恢复邮箱随结果加密保存。普通 OAuth 结果不能使用 `/export` 冒充浏览器上号凭证。

常见错误：401 未登录；403 角色或权限不足；404 任务不存在或非本流程任务；400 配置错误、邮箱不符、授权撤销或不可刷新；503 队列或加密配置不可用。入队失败会将任务标为 FAILED_FINAL。外部网络故障保留旧 token，允许重试刷新。

## 发布

提交推送后，在部署机器拉取代码并按 `gfa-service-ops` 的常规服务更新流程重启；仅 Web/API/Worker 变化，无需发布 Wails 客户端。正式使用前，以有权管理的测试 Google 账号完成一次真实授权验收。静态检查、模拟 Google 响应的测试不能证明真实账号风控、第三方客户端或充值网站兼容性。
