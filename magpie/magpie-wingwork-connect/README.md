# magpie-wingwork-connect

把 **iKooky（WingWork）账号**接入 [magpie](https://usemagpie.ai/)，**零配置** —— 复用桌面应用自身的登录态，你无需在 magpie 里再登录一次，也不需要 API Key，**不依赖 omp**。

模型以 `wingwork/<id>` 出现。账号的**两个免费模型**是：

- `wingwork/deepseek-v41-flash` —— DeepSeek V4.1 Flash（免费）
- `wingwork/spark-x2.6` —— Spark X2.6（免费）

其余付费模型（`wingwork/claude-sonnet-5-5`、`wingwork/claude-opus-5-5`、`wingwork/qwen3.8-flash`、`wingwork/kimi-k3` 等）在账号有额度时同样可用。模型列表来自账号自己的 `provider-config` 名册，不是硬编码。

> ⚠️ 仅供个人研究/学习用途 —— 驱动的是**你自己的** iKooky 账号，仅在本机运行。与科大讯飞 / iFlytek / Kooky / WingWork 无任何关联；请遵守相应服务条款。

## 工作原理

WingWork 桌面端把模型请求发往 One 平台网关上的一个 **Anthropic Messages 兼容面**，并用一个 `sk-…` 令牌鉴权。那个令牌**不落盘**：桌面端每次启动时用渲染进程里的**账号 JWT** 去换取它。本插件做同样的事，只是跑在 magpie 自己的插件宿主里：

1. **读账号 JWT 与租户** —— 从桌面端 Chromium 的 LevelDB `Local Storage` 里读出 `super-assistant-userInfo.access_token` 和 `kooky-user-info.tenantScopes[0].tenantId`（Windows：`%APPDATA%\Kooky\Local Storage\leveldb`）。文件**只读**。
2. **换取令牌与名册** —— `/kooky-api` 面要求请求带租户头 `tid`，不带就回 `401 Token tid required`。插件先 `GET {origin}/kooky-api/api/client/v3/cli/config`（失败再试 v2），带 `Authorization: Bearer <账号 JWT>` 和 `tid: <tenantId>`；响应里的 `ANTHROPIC_AUTH_TOKEN` 是推理用的 `sk-…` 令牌。随后读 `provider-config` 拿账号的两个渠道名册（`kc-oc` 是首选，含两个免费模型及其 `supports_thinking` / `supports_vision` 标记）。令牌**只驻留内存**。
3. **按 Anthropic 协议直连** —— 两个渠道的推理面都是 `{origin}/api/llm/console/chat/v1/messages`，magpie 用 `@ai-sdk/anthropic` 直连；没有协议翻译。loader 负责把 transport 可能拼出的 `/console/chat/messages` 纠正为 `/console/chat/v1/messages`。
4. **补齐思考协议** —— 网关的 Claude 5.5 一代模型**拒绝** `thinking.type: "enabled"`（400），要的是自适应线格式（`thinking.type: "adaptive"` + `output_config.effort`）；免费 DeepSeek 不开推理，Spark X2.6 两套线格式都收。loader 按家族改写这一处，其余请求原样透传。
5. **失效自愈** —— 上游返回 401/403 时丢弃内存令牌、重新换取一次并重放该请求。

插件发出的每个请求都带 `User-Agent: WingWork`：One 平台的 `/kooky-api/*` 面对**明显的脚本客户端 UA**（`curl/…`、`Python-urllib`）返回 HTML 403 拦截页，与令牌无关。

## 认证：租户头 `tid`

`/kooky-api` 的每一行都按租户限定；不带租户时网关回 `401 {"detail":"Token tid required"}`，这是**请求缺 `tid` 头**，不是令牌失效。桌面端自己的旧版调用只发 `Authorization`，所以会出现「桌面端已登录、插件却报 401」的假象。

插件的做法：

- 从 `kooky-user-info` 的 `tenantScopes[0].tenantId` 读出账号租户（读不到时用默认租户 `1`）；
- `cli/config`、`provider-config`、额度查询都带 `tid: <tenantId>`，并保留 `Authorization: Bearer <账号 JWT>`。

免费模型不需要额度，实测（2026-11-30）用同一份账号 JWT 换取到的 `sk-…` 令牌即可直连：

| 模型 id | 显示名 | 额度 |
| --- | --- | --- |
| `deepseek-v41-flash` | DeepSeek V4.1 Flash（免费） | 免费，`credit=0/0` |
| `spark-x2.6` | Spark X2.6（免费） | 免费 |

付费模型在额度为 $0 时由上游回 `403 用户额度不足`，这是账号额度状态，不是插件故障。

## 额度

额度仍从同一个 `provider-config` 面读：

```
GET {origin}/kooky-api/api/client/v1/provider-config/providers/kooky?channel=all
  Authorization: Bearer <账号 JWT>
  tid: <tenantId>
  X-KC-Account: <账号名>
→ quota = { balance, used, total, used_percent, fixed_quota,
            quota_type, reset_date, short_term_temp_quota }
```

本插件的 `usage` 钩子把它映射成 `每月额度` 进度条（`$已用 / $总额`，带 `reset_date`）。免费账号的 `total` 为 0，此时不画进度条——这是免费计划的真实状态，不是读不到。

## 安装

```bash
magpie plugin add /path/to/ai-tool-plugins/magpie/magpie-wingwork-connect
magpie plugin login wingwork           # 只有一个方式：用桌面端的登录态
magpie plugin                          # wingwork (WingWork, 9 models)  signed in as <账号>
magpie provider test wingwork deepseek-v41-flash   # 免费 DeepSeek
magpie provider test wingwork spark-x2.6        # 免费 Spark
```

`magpie provider test wingwork`（不指定模型）会把名册里每个模型都打一遍；额度为 $0 时付费模型会如实在该行报 `403 用户额度不足`，这不影响两个免费模型。

## 环境变量（可选）

| 变量 | 作用 |
| --- | --- |
| `WINGWORK_USER_DATA` | 覆盖桌面端 Chromium user-data 根目录（默认 `%APPDATA%\Kooky`） |
| `WINGWORK_ACCESS_TOKEN` | 直接指定账号 JWT，跳过 LevelDB 读取（容器 / 非默认安装路径） |
| `WINGWORK_ORIGIN` | 覆盖 One 平台网关 origin（默认 `https://one.iflytek.com`） |

## 模型与思考协议

模型列表来自账号自己的 `provider-config` 名册（不是硬编码），只有拉取失败时才回退到代码内的静态兜底列表。思考协议按后端分两套线格式，插件在 loader 里按家族改写请求：

| 模型 | 思考协议 | 可选 effort |
| --- | --- | --- |
| `wingwork/claude-sonnet-5-5`、`claude-opus-5`、`claude-opus-5-5` | 自适应（`thinking.type: "adaptive"` + `output_config.effort`） | low / medium / high / xhigh / max |
| `wingwork/snt-4.6`（`cli/config` 回退名册） | 自适应 | low / medium / high |
| `wingwork/spark-x2.6` | 传统 budget（`thinking.type: "enabled"` + `budget_tokens`；自适应也收） | 由 magpie 侧统一映射 |
| `wingwork/deepseek-v41-flash` | 不开推理（`supports_thinking: false`） | 无 |
| 其余（付费 DeepSeek / Qwen / Kimi） | 传统 budget | 由 magpie 侧统一映射 |

> 经典 budget 形式只有 token 预算、没有档位，而自适应面没有预算字段；插件把预算分段映射到该模型接受的档位（≤2048 → low，≤8192 → medium，≤16384 → high，≤32768 → xhigh，更高 → max）。

**上下文窗口**：名册下发真实窗口时采用之，但一律不超过网关前端的 **500k** 输入上限；没有下发的按 200k 保守上报。

## 测试

沙箱里跑，别碰你正在用的 magpie：

```bash
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }
m plugin add /path/to/ai-tool-plugins/magpie/magpie-wingwork-connect </dev/null
m plugin
m plugin login wingwork
m provider test wingwork deepseek-v41-flash
m provider test wingwork spark-x2.6
```

## 与 omp 插件的关系

本仓库另有 [`omp-wingwork-connect`](../../omp/omp-wingwork-connect)，把同一个账号接进 **omp**。两者互不依赖、可同时安装（令牌各自只在各自进程内存里），也可只装其一。

## 关于对话记录

通过本插件发出的对话**会像桌面端一样被服务端记录**，这**不是插件行为**，无法从插件侧关闭：

- 插件唯一的落盘是**无** —— 换取的令牌只驻留内存；账号 JWT 来自桌面端文件，插件不复制、不改写。
- 记录发生在**服务端，按账号归档**，因此落在同一个云端会话/用量历史里。
- 结论：这是**上游账号属性**，不是可配置项。

## 免责声明

- 本项目**仅供个人学习与研究使用**。它驱动的是**你自己**机器上**你自己的** iKooky 账号，不适用于任何商业用途或超出个人合理使用范围的情形。
- 它依赖的是 iKooky **客户端端点**（并非官方公开 API）。上游随时可能更改协议，届时本插件可能需要跟进适配。通过第三方客户端使用你的账号，须遵守相应服务条款；由此产生的一切后果（包括但不限于账号限制、额度扣除、服务中断）由你自行承担。
- 本项目与 科大讯飞（iFlytek）、Kooky、WingWork **无关联、未经授权、亦未获其背书**。产品名称仅用于描述兼容性；其商标归各自所有者所有。
- 作者对因使用或误用本项目造成的任何直接或间接损失不承担任何责任。

## 许可证

MIT —— 见 [LICENSE](./LICENSE)。
