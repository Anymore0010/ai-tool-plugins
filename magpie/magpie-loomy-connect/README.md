# magpie-loomy-connect

把 **Loomy 账号**接入 [magpie](https://usemagpie.ai/)，支持两种登录方式：**读取本地 Loomy 桌面端登录凭据**（零配置，不复制令牌）或 **浏览器网页登录**（走与 Loomy 桌面端相同的 PKCE 网页登录流程，**不需要本机安装 Loomy**）。不需要 API Key，**不依赖 omp**。另外支持 Loomy 的**每日自动签到**（网页登录会自动拿到网页会话 `loomy_web_session`；读取本地凭据时可另填，见下）。

模型以 `loomy/<id>` 出现（例如 `loomy/spark-x2.6`、`loomy/GLM-5.3-Flash`、`loomy/deepseek-v4.1-flash-1017`），与其它供应商一样可供所有 agent 使用。

> ⚠️ 仅供个人研究/学习用途 —— 驱动的是**你自己的** Loomy 账号，仅在本机运行。与讯飞 / xfinfr / Loomy 无任何关联；请遵守相应服务条款。

## 工作原理

Loomy 没有推理 API Key：登录讯飞账号后拿到的 **账号 session 令牌**就是每次模型请求的凭据。本插件支持两种登录模式，把账号当成一个 OpenAI 兼容供应商接进来：

1. **登录 / 读凭据** —— 两种模式：
   - **本地凭据**：读 `{Loomy 配置根}/userData/auth-session.json` 的 `session`（32 位十六进制）。配置根在 **Windows 上是 `C:\Users\Public\Loomy\<sha256(用户名) 前 12 位>\`**（`%APPDATA%\Loomy` 只有 Chromium 缓存），可用 `LOOMY_CONFIG_ROOT` 覆盖；只读、不复制，桌面端退出登录这里立即感知。
   - **浏览器网页登录（无需安装 Loomy）**：复刻桌面端自己的 PKCE 网页登录：`POST /api/auth/desktop/requests` 生成授权链接 → 浏览器里完成登录（短信或微信）→ 把页面给出的 `loomy-desktop://auth/callback?...` 登录凭证粘贴回来 → `POST /api/auth/desktop/token` 拿到 `loomy_web_session` → `POST /api/workspace/auth/model-session` 换取模型网关 session。网关 session 和网页会话保存在 magpie 自己的 `plugin-auth.json`；模型网关 session 临近过期时，插件会用保存的 `loomy_web_session` 再次调用 `model-session` 自动续期，网页会话本身失效时需重新登录。网页会话同时用于每日签到。
2. **取基址** —— 优先读桌面端**实际部署**的 `opencode.json` 里 `provider.imodel.options.baseURL`（生产为 `https://loomyad.xunfei.cn/api/v1`）；没有桌面端或读不到时使用生产默认值。
3. **按模型直连** —— magpie 用 `@ai-sdk/openai-compatible` 与平台对话，模型名册来自 `GET /models`（服务端控制）。
4. **补齐必要头** —— 账号 session 同时以 `token` 与 `Authorization: Bearer` 发出（不同面读不同的那个），并带上 Loomy 2.0 客户端身份（`X-Loomy-Client`、`X-Loomy-Kernel`、`X-Loomy-Device-ID`、每请求新铸的 `traceparent` 与 `TurnId`）；请求体一律 `application/json;charset=utf-8`（缺 charset 上游会按 GBK 解码中文）。业务码 `020002`/`100002` 表示登录态失效，会被翻成 magpie 能识别的 401。
5. **每日签到** —— 调 `https://loomy.xunfei.cn/api/workspace/points/daily-check-in`，携带网页会话 Cookie `loomy_web_session` 和北京时间的 `businessDate`。签到成功才会把当日赠送积分入账；该接口幂等，重复调用返回同样结果，因此只报「今日已签到」，不声称本次新领。

### 实测到的上游行为（逆向结论）

| 观察 | 实测结果 | 插件的应对 |
| --- | --- | --- |
| 推理协议 | `POST {base}/chat/completions`，标准 OpenAI chat-completions（SSE、工具调用、`reasoning_content`） | 不做协议翻译 |
| 鉴权 | 账号 session 以 `token` + `Authorization: Bearer` 双头发送 | loader 两个都设，并覆盖调用方传来的凭据 |
| `traceparent` | 缺失即挂死到超时 | 每请求新铸 |
| 模型名册 | `GET /models` 带 `protocol` / `context_length` / `max_output_tokens` / `reasoning_efforts` / `default_reasoning_effort` / `capabilities` | 全量映射到模型配置（上限、推理档位、图片输入、工具调用） |
| 模型类型 | `type` 分 `chat` 与 `image`；视频模型（Seedance）虽是 `chat` 但输出模态只有 `video` | 只暴露 `type=chat` 且输出含 `text` 的对话模型 |
| 点数倍率 | **印在显示名里**（`DeepSeek V4.1 Flash(x2.0)`、`（x0.8）`），`x0.0` 为限时免费 | 解析为 magpie 的 `rate`（模型选择器会显示）；`x0.0` 标为 `free` |
| 点数模型 | **两个池子**：**每日积分**（平台每天赠送 **5000** 分，按北京时间每日重置）与**长期积分**（做任务或「重置」获得，无上限）。可用总额 = 两者之和 | 额度卡片显示每日积分进度条（对照 5000 分或服务端给出的上限），余额显示两池合计 |
| 点数结构 | 个人账号**没有**独立余额接口（`team-points/balance` 回 `当前未切换到团队`）；`GET /api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat` 一次返回 `balance`（长期池）、`dailyBalance`（**每日池**）；有 `dailyLimitPoints`/`dailyRemainingPoints` 时也一并使用 | 额度卡片用这个接口（v1 明细账分页不稳定且数据量大，不再翻账本）；v2 偶发业务错误时重试一次，仍失败则退回 v1 首页余额，避免额度卡片偶发消失 |
| 两个池子的总量 | 每日池平台固定赠送 **5000** 分，`dailyLimitPoints` 那一族字段服务端通常不返回；长期池总量也不发布 | 每日进度条用 `dailyRemainingPoints/dailyLimitPoints`，缺省时用账本余额对照 5000 分并夹在 0–100%；长期池只显示余额，不编造分母；`balance` 显示两池可用合计 |
| 点数服务基址 | 桌面端 `points-config.json` 里存的可能是**另一个环境**（会拒绝当前登录态） | 默认取推理同源（可用 `LOOMY_POINTS_BASE` 覆盖） |
| 思考开关 | `enable_thinking` 与 `reasoning_effort` 都接受 | 名册的 `reasoning_efforts` → magpie variants（`reasoningEffort`） |
| 模型类型 | 生图模型 `type=image`；视频模型（Seedance）虽是 `type=chat`，但输出模态只有 `video` | 只保留输出含 `text` 的对话模型 |
| 网页登录 | 桌面端走浏览器 PKCE：`POST /api/auth/desktop/requests` → `authorizeUrl` → 登录后回调 `loomy-desktop://auth/callback?code=...&state=...&request_id=...` → `POST /api/auth/desktop/token` 设置 `loomy_web_session` → `POST /api/workspace/auth/model-session` 返回带 `expiresAt` 的模型网关 `session` | 插件实现同一流程；页面没有客户端接管时点「没有响应？点击复制登录凭证」，把整段回调凭证粘贴回终端完成登录；session 到期前用 `loomy_web_session` 自动续期，续期接口不可用时回退旧 token 交给上游判定 |
| 网页签到 | `POST https://loomy.xunfei.cn/api/workspace/points/daily-check-in`，需 `loomy_web_session` Cookie，网关 session 不能代替它，也没有接口互换 | 网页登录会自动保存该 Cookie；本地凭据模式可选填；没有就只报失败原因，不发请求；Cookie 失效不影响对话登录态 |

## 安装

```bash
magpie plugin add /path/to/ai-tool-plugins/magpie/magpie-loomy-connect
magpie plugin login loomy            # 选「网页登录（浏览器）」或「desktop's sign-in（读取本地凭据）」
magpie plugin                        # loomy (Loomy, N models)  signed in as <手机号>
magpie provider test loomy           # 每个 API 发一个很小的请求
magpie quota                         # 每日进度条：4962 / 5000 分（1%），余额为两池合计
```

### 不装 Loomy 客户端：浏览器网页登录

1. 运行 `magpie plugin login loomy`，选择 **Loomy 网页登录（浏览器，无需安装客户端）**。插件会请求登录链接并在浏览器打开 Loomy 登录页（加 `--no-open` 则只打印链接）。
2. 在网页上完成登录（短信验证码或微信均可）。
3. 如果浏览器提示要打开 Loomy 客户端，点页面上的 **「没有响应？点击复制登录凭证」**（或「打开 Loomy」旁的同名按钮），复制形如 `loomy-desktop://auth/callback?code=...&state=...&request_id=...` 的整段登录凭证。
4. 回到终端，把整段凭证粘贴到提示处并回车。插件会换取网关 session，并把网页会话 `loomy_web_session` 一并保存（每日签到可直接用）。

> 网页登录模式不读也不依赖本机 Loomy 文件；选择「desktop's sign-in（读取本地凭据）」则仍是用桌面客户端当前登录态，并会询问可选的网页会话 `loomy_web_session`。

装好后 agent 就能用 `loomy/<model>`，和其它供应商的模型一样。

### 打开每日自动签到

1. 用「Loomy 网页登录（浏览器）」方式登录时，网页会话 `loomy_web_session` 会自动保存，跳过下面两步。
2. 用本地凭据模式时：在浏览器打开 <https://loomy.xunfei.cn> 并登录 Loomy 账号，从浏览器开发者工具 → Cookies 里复制 `loomy_web_session` 的值（整段 `Cookie` 头也可以，插件会截出它）。
3. 重新执行 `magpie plugin login loomy`，选择「desktop's sign-in（读取本地凭据）」，在「网页会话 loomy_web_session」提示处粘贴并回车。

magpie 设置里保持 `pluginCheckins.loomy` 开启（本机 `settings.json` 已开），它就会每天自动调用插件的 `checkin` 钩子；
手动想刷新网页会话时同样重跑第 3 步即可。没有填网页会话时对话照常工作，只是签到会明确报缺少 `loomy_web_session`。
网页会话过期时签到报 HTTP 401/重定向，按第 1–3 步换一个新值即可，不影响对话的登录态。

## 环境变量（可选）

| 变量 | 作用 |
| --- | --- |
| `LOOMY_CONFIG_ROOT` | 直接指定 Loomy 配置根（跳过按用户名算出的路径） |
| `LOOMY_SESSION` | 直接给出账号 session，完全跳过桌面应用 |
| `LOOMY_API_BASE` | 覆盖推理基址 |
| `LOOMY_POINTS_BASE` | 覆盖点数服务基址 |
| `LOOMY_WEB_BASE` | 覆盖网页登录 / 网页签到基址（默认 `https://loomy.xunfei.cn`） |
| `LOOMY_WEB_SESSION` | 直接提供网页会话 `loomy_web_session`（优先于账号里保存的值） |

## 测试

沙箱里跑，别碰你正在用的 magpie：

```bash
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }
m plugin add /path/to/ai-tool-plugins/magpie/magpie-loomy-connect </dev/null
m plugin
m plugin login loomy
m provider test loomy
m provider test loomy spark-x2.6    # 指定模型
m quota
```

## 与 omp 插件的关系

本仓库另有 [`omp-loomy-connect`](../../omp/omp-loomy-connect)，把同一个账号接进 **omp**。两者互不依赖、可同时安装，也可只装其一：magpie 侧不需要 omp 在跑。

## 关于对话记录

通过本插件发出的对话**会像桌面端一样被服务端记录**，这**不是插件行为**，无法从插件侧关闭：

- 插件自己不写任何文件 —— 本地凭据模式下 session 来自桌面端文件，插件只读、不复制、不改写。magpie 会把"已登录"状态写进它的 `plugin-auth.json`：网页登录模式下其中保存着换来的网关 session 与网页会话 `loomy_web_session`（插件在内存中自动续期，不改写 magpie 的文件）；本地凭据模式下通常不含网关令牌，但你填写的网页会话由 magpie 保存在那里供每日签到使用。
- 记录发生在**服务端，按账号归档**。
- 结论：这是**上游账号属性**，不是可配置项。

## 关于网页会话

`loomy_web_session` 是 loomy.xunfei.cn 网站的登录 Cookie，只用于每日签到。它和桌面端/网关的账号 session 是两套凭据，不能互相替代；网页登录会同时得到两者并自动保存，本地凭据模式则需要单独提供。
不填它不会影响模型调用；填错或过期只会让每日签到失败，并把原因写进 magpie 的签到记录。

## 免责声明

- 本项目**仅供个人学习与研究使用**。它驱动的是**你自己**机器上**你自己的** Loomy 账号，不适用于任何商业用途或超出个人合理使用范围的情形。
- 它依赖的是 Loomy **桌面/网页客户端端点**（并非官方公开 API）。上游随时可能更改协议，届时本插件可能需要跟进适配。通过第三方客户端使用你的账号，须遵守相应服务条款；由此产生的一切后果（包括但不限于账号限制、点数扣除、服务中断）由你自行承担。
- 本项目与 讯飞 / xfinfr / Loomy **无关联、未经授权、亦未获其背书**。产品名称仅用于描述兼容性；其商标归各自所有者所有。
- 作者对因使用或误用本项目造成的任何直接或间接损失不承担任何责任。

## 许可证

MIT —— 见 [LICENSE](./LICENSE)。
