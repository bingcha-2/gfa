# 目标 AK/RT：补充检索与验收状态

核对日期：2026-11-30。目标为获授权 Google 账号的凭证：RT 用于后续账号登录，AK 用于用户指定的后续付款流程。文件中出现 `access_token` / `refresh_token` 或 RT 以 `1//` 开头，均不单独构成用途兼容的证明。

**当前未完成目标凭证验收。** 已实际取得、核验邮箱并成功续取的普通 OAuth 凭证只有 `openid` 与用户邮箱/基本资料权限，不能据此确认账号登录或付款能力。

## 本次检索结果

| 来源 | 实际发现 | 对本项目的意义 |
| --- | --- | --- |
| [Stack Overflow：Google web authentication broker](https://stackoverflow.com/questions/39224755/auth-by-google-web-authentication-broker) | 2016-08-30 的提问直接涉及 `OAuthLogin` scope 失效；本次通过 Stack Exchange API 未取得其答案。 | 是历史问题记录，不是现行解决方案。 |
| [Stack Overflow：Google Authentication + Ubertoken](https://stackoverflow.com/questions/18153538/android-google-authentication-ubertoken) | 2013-08-09 的提问讨论已有 SID/LSID 后的网页登录会话转换问题。 | 不提供当前账号新签发标准 RT 的完整方法。 |
| [agileguy/nest-cli 源码快照](https://github.com/agileguy/nest-cli/blob/27edc3cdd74c76b87e7a88c7419864074d91a88d/nest_cli/wifi/client.py) | 源码记录了作者在 2026 年对 Nest Wi-Fi 的验证，区分 Android master token 和标准 OAuth RT，并记录旧 OnHub 获取入口的失败情况。 | 说明有 OAuthLogin AK 的 Android 路线不等于取得标准 RT；其 Nest Wi-Fi 结果不能证明本项目的付款兼容性。 |
| [HelpFreedom/youthub 的测试脚本快照](https://github.com/HelpFreedom/youthub/blob/a3ada3a8daef55e0352f6f5afec1e8f16d3f2af4/test_tvpair.py) | 有 OAuthLogin/RT 相关代码，但实际授权仍使用 OOB 回调，且测试代码输出上游响应正文。 | 未执行，不能因仓库较新或含 RT 字段就认为可用。 |
| X/Twitter | 检查了搜索引擎中的相关索引，未发现可直接验证的匹配方案；直接访问 X 的 OAuthLogin 搜索超时。 | 未完成 X 站内内容核验，不能声称已穷尽 X 或验证了某条推文的方法。 |

GitHub 的精确原生入口检索还命中了自称用于 SSO 漏洞利用的旧 PoC。它不属于本项目要交付的正常授权方案，未运行、未接入业务代码。

## 与原截图助手的协议差异

读取了截图网站当前提供的 [Google 授权助手 ZIP](https://vip666ai.gptai.pro/downloads/gptai-google-helper.zip)，版本为 1.5.4。仅作源码核对，未安装运行。

其授权中继校验原生回调、委托客户端、OAuthLogin scope 和 PKCE；支持的入口包含 iOS 原生 SDK 的 SafariVC 路径。扩展将捕获的回调交给网站端流程，本身没有提供一个独立、完整的标准 RT 生成器。因此，Chrome DICE 与普通 OAuth 的结果都不能直接替代这套原生流程的验收。

此前在普通 OAuth 入口尝试原生回调，Google 返回 `Custom scheme URI not allowed` / `invalid_request`。这个结果只证明该次请求被拒绝，不能推广为所有原生 SDK 授权都不可用。

本次另对原生 SafariVC 入口做了一次不带账号和 cookie 的请求结构检查，Google 返回 HTTP 400。没有进行账号授权、授权码交换或取得 RT。尚缺完整、受支持的原生授权上下文；不能将此结构检查记作完整原生流程的实测。

## 官方说明与现有阻点

[Chromium 的 API Keys 文档](https://www.chromium.org/developers/how-tos/api-keys/#signing-in-to-chromium-is-restricted) 明确说明浏览器账号登录 token 的生成受到限制，并描述测试账号准入要求。第三方内核配上任意 OAuth 客户端并不代表有权签发相应凭证。该文档也说明 Chromium 衍生产品中的默认 `chrome.identity.getAuthToken` 依赖受限 API。

这与本机已观察到的状态相符：当前 AdsPower 环境有 Google 网页登录态，但浏览器账号一致性为 `None`；项目现有普通客户端申请 OAuthLogin 被 Google 返回 `invalid_scope`。不能仅靠重复网页登录或换回调参数判定问题已解决。

[Google OAuth 官方概述](https://developers.google.com/identity/protocols/oauth2) 要求应用检查实际获授 scope；AK 的能力由获授权限决定，RT 的续取成功也不能扩大这些权限。

## 后续验收标准

1. 真实 Google 授权响应签发 AK 与非空标准 RT；明确实际客户端、权限和任何使用约束。
2. 用对应客户端实际续取 AK，并核对 Google 账号身份。
3. 实际验证 RT 能建立目标账号登录态。只有 token 格式或续取成功不算通过。
4. 核对后续付款流程接受的客户端及权限，并优先使用其只读核验能力。仅取得 AK 不算付款兼容已通过；本次未提交付款。
5. 通过对应验收后再标记目标完成，并按 `email` / `refresh_token` / `aux_email` 导出。

目前需要补齐受支持的原生授权握手或符合准入要求的浏览器授权配置。尚无证据可以保证当前 AdsPower 环境必然取得目标凭证；不能把普通身份权限 token、Android master token 或第三方网站自己的 token 重新命名来替代。
