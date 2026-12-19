---
name: gfa-family
description: 管理本机 Docker GFA 控制台（127.0.0.1:3001）的 Google 家庭组全流程。支持母号与子号分开导入、母子合并单窗配对、真 Ultra 空组优先匹配、入组与同窗免重登抓 RT、AGY 与会员等级自动实测、掉 Free 清退保母号、废号归档、AdsPower 6 槽热缓存与常驻人工窗口、批次跟踪及下载目录中文文件明文导出。
---

# GFA 本机家庭组管理

通过技能目录下的 `scripts/gfa.py` 调用本机 Docker GFA 控制台 API（`http://127.0.0.1:3001`）。工作区根目录下可直接运行：

```sh
python3 GFA/.agents/skills/gfa-family/scripts/gfa.py status
```

（若当前目录已在 `GFA/` 下，路径为 `.agents/skills/gfa-family/scripts/gfa.py`。）

所有输出结果（含邮箱、明文 `refresh_token`、2FA 动态码、套餐等级、任务详情与导出文件路径）均按原样明文返回，不做打码或隐藏；时间统一按北京时间（UTC+8）展示。

## 会话与基础查询

- **自动续登**：会话保存在 `~/.config/gfa-local/family-session`，管理员续登凭据保存在 `~/.config/gfa-local/admin-creds.json`。遇到会话缺失或 `401` 时脚本自动刷新 token 并重试，无需重复输入密码。首次初始化可执行 `login <管理员邮箱> --save < <密码文件>`。
- **常用查询**：
  - `health`：检查 `/api/health` 服务在线状态。
  - `runtime`：查看在线 Worker、队列任务数、AdsPower 浏览器环境库存与槽位占用、代理延迟。
  - `status [邮箱]`：总览母号、家庭组、子号及近期任务；传入具体邮箱时自动包含已归档记录。
  - `members --group <组ID>`：查看指定家庭组内成员列表及 `ACTIVE` / `PENDING` 状态。
  - `tasks [--limit 20]` / `task <任务ID> [--wait 60]`：查看近期任务列表或轮询单任务至完成。
  - `--no-sms-unlock`：可选参数，支持在导入、同步、配对、进组、授权等流程中跳过调用 `GUNLOCK*` 短信二验解锁码（适用于不想消耗二验码的场景）。

## 一、母号与子号导入及单窗口配对

| 场景 | 命令 | 说明 |
| --- | --- | --- |
| 单独导入母号 | `import-mother [--skip-setup] [--apply]` | 从标准输入导入母号；默认自动排入建家庭组、开 Google One 共享和抓母号 RT（仅入库不建组加 `--skip-setup`） |
| 导入母号并等待完成 | `onboard-mother [--wait 300] [--apply]` | 导入母号并自动轮询建组同步任务，完成后返回母号 `hasToken` 与 `health`（AGY + `paidTier`） |
| 单独导入子号 | `import-child [--apply]` | 从标准输入导入子号进待命池；若行内自带 `1//...` RT 自动落库并排入后台健康实测 |
| 导入子号并自动匹配入组 | `onboard-child [已有子号邮箱] [--group <组ID>] [--wait 300] [--apply]` | 导入新子号（或指定库内已有子号），自动优先挑选实测真 Ultra 空母号入组、同窗拿 RT 并核验 Ultra |
| 母号 + 子号同时给并拉组 | `pair --mother <母号邮箱或凭据行> [--child <子号邮箱或凭据行>] [--wait 600] [--apply]` | 母号 1 次窗口登录完成「建组 + 开共享 + 发子号邀请 + 同窗抓母号 RT」，随后自动派发子号 1 次窗口登录完成「退旧空组 + 接邀 + 同窗抓子号 RT + 自动验 Ultra」（共 2 次登录） |

### 导入与配对习惯约定
1. **通用格式直传**：原样传入原始凭据行即可，服务端自动识别 `----`、`---`、`——`、` | `、`Tab`、`:` 等分隔符，兼容无 2FA 母号、任意顺序的恢复邮箱与 2FA 密钥（含 `2fa.live` / `otpauth://` / 空格分组 Base32），自动忽略 `US`、`1`、`null` 等占位词，并将行内 `1//...` 直接存入 `refreshToken` 字段。`pair` 也支持 `--mother -`（标准输入第 1 行为母号，后续行为子号）。
2. **已存在/已归档账号默认不覆盖**：当导入或配对的邮箱在库中已存在（无论在用还是已归档），默认不覆盖原数据、不自动取消归档，直接返回 `existingDetails` / `motherConflict` / `childConflicts`（包含当前状态、是否归档、归档原因、是否有 RT、健康度）。先向用户展示现有状态确认；需要更新凭据时加 `--overwrite`，需要从归档恢复时加 `--unarchive`。
3. **软性空组优先（无硬性人数限制）**：自动挑选母号时按「实测 `paidTier` 真 Ultra 且 AGY 正常 → 0 子号空组优先 → 每组先铺 1 个子号」排序；空组用完或显式指定 `--group` 时可继续使用 Google 原生剩余空位（最多 5 子号），不做死板人数限制。

## 二、有 RT / 无 RT 处理与 AGY + 会员等级自动验证

- **已有 RT 的账号**：直接走粘性代理（Sticky Proxy）零开窗预检 Google、Antigravity（AGY）及会员等级 `paidTier`；只要 RT 有效（非 `REAUTH`），建组或进组流程只做家庭组网页动作，**绝不重复跑 OAuth**。
- **没有 RT（或 RT 已失效 `REAUTH`）的账号**：在母号同步或子号接受邀请的**同一个已登录浏览器窗口**内直接免重登完成 OAuth 提取 RT（确需跳过同窗抓 RT 可加 `--skip-rt`）。
- **自动核验 AGY 与 Ultra 等级**：母号或子号拿到 RT 及确认入组 `ACTIVE` 后，后台通过并发检测队列（消除 `400 正在检测其他请求`）自动实测 `google`、`antigravity` 与 `paidTier`（区分 `g1-ultra-tier` 与 `free-tier`）。若子号刚进真 Ultra 母号组因 Google One 权益同步延迟暂显 `free-tier`，服务端会自动安排一次 **30 秒延迟复检**。

## 三、健康巡检、掉 Free 清退保母号与废号归档

- **健康巡检 (`audit`)**：
  - `audit [--mothers | --children] [--include-archived]`：快速汇总真 Ultra 母号、掉 Free 但仍有组员的母号、未入组待命子号以及 `REAUTH` / `VERIFY` / `DISABLED` 账号。
  - `audit --probe --apply [--only-in-group]`：批量通过粘性代理主动实测未归档且有 RT 的母号/子号最新 AGY 与 `paidTier` 状态。
- **掉 Free 母号清退子号（母号不归档！）**：
  - `evict-free [母号邮箱] [--group <组ID>] [--wait 300] [--apply]`：将掉为 `free-tier` 或订阅到期的母号名下子号在单次母号窗口内一键踢出（子号保留原有 RT 回到待命池可重新配入其他 Ultra 组），**母号本身保留在未归档列表（`motherArchived: false`）**。
  - `evict-free --unmanaged [--apply]`：清退未归档母号组内不在本机子号池中的外部成员。
- **废号结构化归档与恢复 (`archive` / `unarchive`)**：
  - `archive --mothers|--children <邮箱1,邮箱2> [--reason AG_DISABLED] [--note 备注] [--evict] [--apply]`
  - 或按规则匹配：`archive --mothers|--children --match ag-disabled|google-disabled|phone-after-totp|password-invalid|verify-stuck|reauth-failed [--evict] [--apply]`
  - 子号归档加 `--evict` 时会同步把该废子号从当前母号家庭组移除，腾出母号席位。
  - 取消归档：`unarchive --mothers|--children <邮箱1,邮箱2> --apply`（或 `--match <原因>`）。

## 四、AdsPower 6 槽母号热缓存与常驻人工窗口 (`browser`)

本机 AdsPower（上限 12 环境）采用 **6 个 `GFA-mother-*` 常驻热母号槽 + 5 个并发临时槽 + 1 个人工机动槽**：
- 已归档、封禁或掉 Free 空母号自动清理热环境；满 6 个需热替换时，优先淘汰「已配好子号近期少操作」的空闲母号（按 `lastUsedAt` LRU），保留空位待拉人的热母号。
- 需要人工看页面、过验证、绑新 2FA 或免重登点 OAuth 时使用常驻前台窗口（无 5 分钟自动关窗倒计时，全程持有账号锁防冲突）：
  - `browser <邮箱> --open [--url <地址>]`：打开常驻前台窗口（母号自动复用已登录的 `GFA-mother-*` 热环境）。
  - `browser [邮箱] --status`：查看当前常驻窗口状态与全部标签页标题/URL。
  - `browser <邮箱> --totp`：实时计算当前 6 位 2FA 动态码与剩余秒数。
  - `browser <邮箱> --new-totp <新密钥>`（或 `--new-totp -` 从标准输入读入）：更新落库该账号的 2FA 密钥并立即返回最新 6 位验证码。
  - `browser <邮箱> --oauth [--wait 60]`：在当前已打开的常驻窗口内直接新建 OAuth 标签页免重登授权，自动保存 RT 并触发 AGY 检测。
  - `browser <邮箱> --finish [--sync]`：关闭常驻窗口并释放锁（母号热环境保留不删；加 `--sync` 顺手触发一次家庭组同步）。

## 五、下载目录中文命名明文导出 (`export`)

默认直接写入 `~/Downloads/`（北京时间 `YYYY-MM-DD_HHmm`，也可通过 `--out-dir` 指定目录，或加 `--stdout` 直接输出全文到标准输出）：

| 命令 | 默认生成文件名 | 内容说明 |
| --- | --- | --- |
| `export child-rt` | `GFA-可用子号RT-YYYY-MM-DD_HHmm.json` | **默认 `--scope in_group --format rt_only`**：导出未归档、已入组（`ACTIVE`）的可用子号明文 `[{"refresh_token": "1//..."}]`；可选 `--scope ultra_ready` / `all_unarchived` 及 `--format with_meta` |
| `export mothers` | `GFA-未归档母号全景-YYYY-MM-DD_HHmm.json` | 所有未归档母号明文详情（邮箱、套餐等级、AG 状态、订阅与到期时间、剩余空位、母号明文 `refresh_token`、名下子号列表及子号明文 `refresh_token`） |
| `export archived` | `GFA-已归档账号原因汇总-YYYY-MM-DD_HHmm.txt` | 首行汇总已归档母号与子号总数量，下方按原因分类统计并列出每条归档明细 |
| `export all` | 一次生成上述全部 3 份文件 | 同步输出三份文件的完整路径与统计数量 |

- **自动清理旧导出文件**：`~/.config/gfa-local/export-manifest.json` 记录每类导出的上一份确切文件路径；每次新导出默认直接按确切路径删除上一份同类旧文件（保留旧文件可加 `--keep-old`），无需扫描整个 `~/Downloads/` 目录。
- 同时保留兼容旧命令：`rt [子号邮箱]`（单查子号时直接返回明文 `refreshToken` 与 `motherEmail`）与 `export-rt [子号邮箱] [--out <路径>] [--stdout]`（`邮箱----RT` 文本格式）。

## 六、单步与批次精细操作参考

- **母号单步**：`sync-mother <母号邮箱> [--apply]`、`mother-oauth <母号邮箱> [--apply --wait 300]`、`mother-check <母号邮箱> [--apply]`、`confirm-login <母号邮箱> [--apply]`、`sync --group <组ID> [--apply --wait 45]`。
- **子号与成员单步**：`join <子号邮箱> --group <组ID> [--apply --wait 300] [--skip-rt]`、`accept-invite <子号邮箱> [--apply --wait 60] [--skip-rt]`、`leave <成员邮箱> [--group <组ID>] [--apply --wait 45]`、`cancel-invite <成员邮箱> [--group <组ID>] [--apply --wait 45]`、`replace <旧成员> --new <新成员> [--group <组ID>] [--apply --wait 60]`、`migrate <子号> --group <新组ID> [--apply --wait 300] [--skip-rt]`。
- **授权与二验解锁**：`authorize <子号> [--apply --wait 60]`、`extract-token <子号> [--apply]`、`consent <子号> [--apply --wait 60]`、`phone-verify <子号> [--apply --wait 60]`、`sms-unlock <子号> [--codes 码1,码2] [--apply]`、`sms-codes [--add 码1,码2 --apply]`、`check-verify [子号]`。
- **批量控制**：`batch join|migrate --group <组ID列表> --children <子号ID列表> [--apply --revision <值>]`、`batch sync|leave|revoke --group <组ID列表> [--apply --revision <值>]`、`batch-status <批次ID>`、`batch-control pause|resume|cancel|retry --group <批次ID> [--apply]`、`retry-task <任务ID> [--apply]`、`cancel-task <任务ID> [--apply]`。
