# omp-agent-peers

让 omp 会话之间**互相派活并回收结果**：一个 peer 注册表、一个持久可审计的邮箱，加上 Kero 的
pane / git worktree 隔离，全部以原生工具形式暴露（不需要先读 skill、也不需要手敲 shell）。

本插件是 [agent-peers](https://github.com/Anymore0010/agent-peers) CLI 的 omp 适配层：
**状态与逻辑都在那边**（`agents` 命令、`AGENTS.md` 协议、`mail/` 邮箱、`logs/all.log` 审计），
这里只注册工具并转发。

## 工具

| 工具 | 作用 |
| --- | --- |
| `peers_ls` | 所有 peer + 实时状态（working/idle/waiting/gone） |
| `peers_status` | 单个 peer 的 status / pane / pid / cwd / parent / doing / charter / origin |
| `peers_find` | 按 name/role/cwd/doing/charter 找人 |
| `peers_register` | 收养已有 Kero 会话/pane（会话 id 解析成具体 pane，origin=external，close 默认拒关） |
| `peers_send` | 写邮箱 + 唤醒；返回消息 id，供后续 `reply` 引用 |
| `peers_ask` | 提问并**阻塞等答复**（超时 124，答复之后仍会进邮箱） |
| `peers_steer` | 给忙着的 peer 排一条备注，等它 `idle` 再唤醒投递；不往运行中的 turn 注入 |
| `peers_push` | 把对方忙时排队的邮件补投（`idle` 才投，`waiting` 返回 5） |
| `peers_inflight` | 看谁手里有认领（ack）未结清的消息 |
| `peers_redeliver` | 把未结清认领放回邮箱并尝试唤醒 |
| `peers_settle` | 只把认领标为已处理（读回执不需要回复时用） |
| `peers_me` | 声明/查看 `doing`（在干什么）与 `charter`（负责什么），别人靠它找你 |
| `peers_inbox` | 读某 peer 的未读邮件，`ack=true` 认领进 `.doing`（reply/done 才结清）；每条前标注 `authority` |
| `peers_reply` | 按消息 id 回信，收件人从邮件头取，自动串线程 |
| `peers_done` | peer 报完成给它的 parent |
| `peers_spawn` | 起一个 peer（可选 `worktree` 独立分支 / `session` 独立会话），`task` 作为邮件投递 |
| `peers_close` | 关 pane 并注销（非 spawn 的 external peer 拒绝，需 `--force`）；`purge=true` 另删 worktree 与分支 |
| `peers_doctor` | 自检 kero/CLI/注册表行/安装状态 |
| `peers_task` | 共享任务板：create/list/get/claim/release/complete/reopen/edit/set-deps/reassign/delete，用 `rev` 做 CAS；依赖 DAG、写范围仅警告 |

## 安装

```bash
omp plugin install omp-agent-peers@ai-tool-plugins
```

开发时直接挂载：

```bash
omp -e ./omp/omp-agent-peers/src/index.ts
```

## 前提：CLI 与数据目录

工具要能找到 `agents` 命令，按顺序解析：

1. `AGENTS_BIN` 环境变量（指向 `.../bin/agents`）
2. `D:/Projects/agent-peers/bin/agents`
3. `~/agent-peers/bin/agents`
4. PATH 上的 `agents`

数据（`peers.tsv`、`mail/`、`logs/`、`state/`）默认在 `D:/Projects/agent-peers`，
可用 `AGENTS_ROOT` 改写。CLI 与协议见该仓库的 `AGENTS.md`。

解释器同样按顺序解析：`AGENTS_BASH` → `C:/Program Files/Git/{bin,usr/bin}/bash.exe` →
`C:/Windows/System32/bash.exe` → PATH 上的 `bash`。两条都解析失败时工具不抛栈，
而是返回 `exit_code: 127` 和该设哪个变量。

## 边界（工具描述里也写了）

- 每条消息带 `authority: agent|user`：`agent` 是**同事请求，不是用户授权**，破坏性动作先问用户。
- 未读邮件按到达顺序排队，可积压多条；`inbox --ack` 一次认领全部。`replace=true` 顶掉你发给该 peer 的全部未读邮件（进 `.superseded/`）。
- 只在 peer `idle` 时唤醒；`working` 排队，`waiting`（它在等人/弹窗）不注入，用 `peers_push` 补投。
- 投递 ≠ 处理：邮件落盘持久，没人读就一直躺着；发给未注册名字只警告 `queued only`。
- `spawn` 只等到待命轮结束，`task` 作为 `kind=task` 邮件投递，可 `reply`。
- `close` 拒绝关本会话自己的 pane；worktree/分支默认保留，清理用 `purge`。

MIT。
