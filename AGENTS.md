# Lodestar 项目指引

Lodestar 是 Bun/TypeScript daemon：从飞书 WebSocket 接收消息，每个群对应一个 `Session`，通过 Codex app-server、Claude Agent SDK、DeepSeek Harness 或 Antigravity CLI 执行任务，以 Feishu Card Kit schema 2.0 展示结果。

Codex、Claude Code 订阅、reclaude、GLM、DeepSeek、OpenRouter、通用中转站（relay）、DeepSeek Harness 和 Antigravity CLI（`agy`）都是受支持能力；文档清理、缺少本机凭据或维护工具选择不构成删除后端的理由。

本文件只放任何改动都要遵守的规则和索引。其余约定按主题写在索引指向的文件里，**动手前先读对应那份**，跨主题的改动几份都读。

## 目录

| 路径 | 职责 | 修改前阅读 |
| --- | --- | --- |
| `cli.ts`、`daemon.ts` | 统一入口（分发在 `src/cli-main.ts`，首次配置与 PID guard 在 `src/daemon-entry.ts`）；WS、Session registry、Card action、本机通知 | `src/guides/daemon.md` |
| `src/` | 会话、后端进程、账号、飞书 API、持久化、worktree | `src/AGENTS.md`，再按主题索引读 `src/guides/` 里对应的一份 |
| `src/cards/` | 卡片模板与展示文本 | `src/AGENTS.md`、`src/guides/cards.md`、`src/cards/AGENTS.md` |
| `scripts/` | 安装脚本、真实飞书探针和人工 smoke | `scripts/AGENTS.md` |
| `docs/` | 安装、群内用法、账号模型及后端说明 | `docs/AGENTS.md` |

## 主题索引

| 要改的内容 | 主要文件 | 先读 |
| --- | --- | --- |
| 命令入口、配置读取、启动与停机、断线重连 | `cli.ts`、`daemon.ts`、`daemon-entry.ts`、`config.ts`、`ws-retire.ts` | [daemon.md](src/guides/daemon.md) |
| 传给 Agent 的环境变量、附件目录、给 Agent 看的错误与诊断 | `agent-env.ts`、`attachments.ts`、`agent-visible-text.ts` | [privacy.md](src/guides/privacy.md) |
| 会话生命周期、群命令、群名与临时群、停止与续接、执行中追加、手机通知 | `session.ts`、`session-*.ts`、`workspace.ts`、`chat-binding.ts`、`auto-btw.ts` | [session.md](src/guides/session.md) |
| 群里 `hi`、单聊面板、主机信息 | `p2p-panel.ts`、`sysinfo.ts`、`top-processes.ts` | [console.md](src/guides/console.md) |
| 写卡、换卡、收尾、公式、页脚 | `cardkit.ts`、`math-render.ts`、`markdown-code.ts` | [cards.md](src/guides/cards.md)；模板与展示文本见 [src/cards/AGENTS.md](src/cards/AGENTS.md) |
| Claude Code 进程、订阅账号与选号、后台任务 | `claude-*.ts`、`session-activity.ts` | [claude.md](src/guides/claude.md) |
| Codex 进程、账号、选号与换号、额度 | `codex-*.ts` | [codex.md](src/guides/codex.md)；刷新节奏见 [token-sources.md](src/guides/token-sources.md) |
| DeepSeek Harness | `dsh-*.ts` | [dsh.md](src/guides/dsh.md) |
| Antigravity CLI | `agy.ts`、`agy-*.ts` | [agy.md](src/guides/agy.md) |
| 模型来源、额度展示与刷新节奏、`md` 选模型、中转站、reclaude | `token-source*.ts`、`relay-*.ts`、`reclaude.ts`、`usage-cache.ts` | [token-sources.md](src/guides/token-sources.md) |
| Agent 的安装与更新 | `agent-updates.ts`、`agent-install.ts` | [agent-updates.md](src/guides/agent-updates.md) |
| 委派 Agent、Agent API、Skill、主会话提示词约定 | `agent-*.ts`、`managed-skills.ts`、`instructions.ts` | [delegation.md](src/guides/delegation.md) |
| 飞书接口、文件与图片交付、网络、本机通知、安装向导建应用 | `feishu*.ts`、`group-file-delivery.ts`、`network*.ts`、`notify*.ts` | [feishu.md](src/guides/feishu.md) |
| 发版、依赖与安全审计 | `package.json`、`.github/workflows/` | [docs/release.md](docs/release.md) |

维护这套说明：新约定写进对应主题，不写回本文件。单份超过 45 KB 就再拆（Agent 一次最多读约 25,000 token），并更新索引。本文件不超过 16 KB：Codex 只读入前 32 KB，超出的部分它看不到。

## 运行中的 daemon

- 修改代码不授权 stop、restart、reload、切换服务或接管。只有当前用户消息明确要求对应操作时才能执行；授权不跨消息、中断恢复或上下文压缩继承。
- “测试”“预览”“发张卡看看”不授权停止、重启、shadow、并行启动 daemon 或改 service 指向。不能无扰验证时说明影响，等待明确许可。
- 重启前只读确认实际 unit，比较 `systemctl --user show <unit> -p ActiveEnterTimestamp`（macOS 用 `launchctl print gui/<uid>/<label>` 取 PID，再看 `ps -o lstart`）与源码 mtime。运行代码不落后则不重启，不用 commit 时间代替启动时间。
- 终止进程前列出 PID 和完整命令，只操作精确 PID 或 unit；禁止 `pkill -f`、`killall` 和宽泛 systemd、Docker、tmux 目标。
- restart 会终止当前对话宿主。命令只执行一次重启，不在同一命令中 sleep 后验证；恢复后用新 PID、启动时间和日志核实。同一用户消息最多重启一次。
- 常驻进程交给系统的服务管理器（Linux 用 user systemd，macOS 用 launchd）；不使用裸 `&`、`nohup` 或临时工具 session 代替服务管理。

## 开发规则

- 一个群只有一个 Session 和一个当前主进程。Codex 使用 app-server JSON-RPC，Claude Code 及其第三方来源使用 Agent SDK streaming input，DSH 使用独立 Node 子进程和 Cordis stdio 桥接，Antigravity CLI 使用本机 `agy acp` 子进程（官方 ACP 服务，stdin/stdout 换行分隔的 JSON-RPC 2.0，一次输入一个 `session/prompt`）；不引入 tmux、JSONL 队列或旁路进程控制。
- 源码运行使用 `bun daemon.ts` 或 `bun run start`；`bun run build` 生成 Node.js 22.19+（22.x）或 24+ 的发布入口，最后由 `scripts/obfuscate-dist.mjs` 对这些打包产物做轻度混淆（同版本结果可复现）；发布包由 Node 运行，Bun 自动加载的 `.env` 行为不适用于 npm 入口。
- 配置默认位于 `~/.config/lodestar/config.toml`，状态位于 `~/.local/share/lodestar/`。新增持久状态通过 `src/paths.ts` 定义，遵循 XDG 和 Windows 路径约定。数据目录与 PID 目录创建时使用 0700（只作用于新建目录，不改已有目录权限）；状态文件经 `state-store.ts` 原子写入（0600），`debug-context.json` 同样如此。读不出来的状态文件不能当空文件直接覆盖：先登记，写入前把原件改名留底，并在群里说明（见 `src/AGENTS.md`）。
- 凭据、本机配置、聊天成员、debug context 和 `~/.codex`、`~/.claude` 内容不得写入跟踪文件。
- 运行日志只保留关键状态和故障摘要，禁止正常协议 payload、命令输出、代码 diff、请求/响应正文及逐步调试流水。日志不能包含用户、群、项目名称、账号备注、路径、可关联的聊天/消息/会话/任务 ID、人数或群数；不使用哈希或匿名编号替代身份。事件说明使用固定字面量，错误通过 `logError` 提取安全类别、错误码及 HTTP 状态，重复诊断通过 `logDiagnostic` 合并且不输出次数；不得直接记录上游 message/stack/stderr。用户侧错误反馈和恢复所需持久状态保留原始信息，不属于普通日志。
- 启动任何后端前都要经 `src/agent-env.ts` 清洗环境，给 Agent 看的错误与诊断先脱敏，细则见 `src/guides/privacy.md`。
- API、模型目录、额度、上传和进程启动失败必须记录并向调用方显示；缺失数据用 `MISS`，不能伪造成功或偷偷更换来源。仅允许对已知瞬态错误有限重试。
- Card action `kind`、共享 `element_id`、群命令、持久化格式和 Token Source id 是协议。改名时同步分发、迁移与测试。
- 工具卡片中的 shell 命令首行写 `# desc: <中文摘要>`，供 `src/cards/shell-command.ts` 提取标题。
- 保留已有改动。依赖变化用 Bun 同步 `bun.lock`，不手改锁文件。

## 验证与发布

- 源码变更运行 `bun run typecheck` 和 `bun test`。构建入口、CLI、依赖或发布路径变更再运行 `bun run build`。
- 共享 Session、Card Kit、飞书协议和持久状态变更最终跑全量测试。双后端接口变更覆盖 Codex、Claude、provider/source 切换和共享卡片。
- Agent 功能的真实调用、续跑和 smoke 测试默认选 GLM Flash；每次先查询实时身份目录，选择 `ready` 项并沿用目录默认 effort。用户明确指定其他模型时按该次要求；GLM Flash 不可用时报告问题，不自动换模型。
- 真实飞书、Agent 登录、Card action、建群/解散和 worktree smoke 需要明确目标群、账号及副作用；涉及运行中的 daemon，仍按「运行中的 daemon」一节授权。
- 发布前通过 `bun test` 与 `bun run build`。未指定 minor/major 时只升 patch；同一版本发布 npm 和 GitHub Packages，推送 `main` 和 tag，创建 GitHub Release。发布只经 GitHub Actions 的 `发布版本` 工作流（本机无仓库令牌，不要本地 `npm publish`），完整步骤与常见坑见 `docs/release.md`。
- `mathjax-full` 随包附带修复后的传递依赖。发布前实际安装 tarball 并运行 `npm audit --omit=dev`，不能只检查源码目录的 overrides 和 Bun 锁文件。Agent 运行目录审计只允许经用户同意、带到期日、上游确无修复版本的单条临时豁免（`scripts/agent-audit.ts`，规则见 `docs/release.md`），不得放宽为整类或整个 Agent 跳过审计。
- Agent 包仅为开发和类型测试依赖，发布运行时由自动更新器安装。DSH 根据每次获取的 latest 递归解析同版本包族，安装快照中的精确版本用于避免包族混装，不构成兼容限制。普通安全依赖用 `bun scripts/sync-security-deps.ts` 同步，Agent 运行目录也应用这些安全修复。tarball 验收实际安装 Agent 并查询原生目录，不断言其版本等于 Lodestar 构建时版本。
- 没有 `gh` 时使用 GitHub REST，临时认证文件用后删除。GitHub Release 标题与正文使用中文（群命令、配置键与模型名保留原文），没有整段英文；正文保持早期简洁风格（普通版本 2～4 条、百余字即可），只面向用户写可感知的功能、修复与必要的升级注意（及安全审计临时豁免），正文首行不重复标题，不写内部函数名/源文件路径/常量/状态文件名，不写背景铺垫长句，不写验证结果、测试数量、单测列表、代码审查或 CI 流水。

<!-- MANUAL: Add manually maintained notes below this line. -->

## 发布凭据与通道（本机实际状态）
- 本机没有 `~/.git-credentials`；GitHub API token 从 osxkeychain 取（`printf 'protocol=https\nhost=github.com\n\n' | git credential fill`），仓库 push 走 SSH。
- GitHub Packages 发布令牌经 GitHub OAuth device flow 获取（scopes `write:packages`），存 `~/.gh-packages-token`（0600）；发布时按清单写临时项目 `.npmrc`，用后即删。令牌在 GitHub 设置的 "GitHub CLI" 授权项下，可随时撤销。
- npmjs 未配置凭据：2026-11-04 v0.21.24 发布时用户决定**暂跳过 npmjs**（无账号，`supercc168` 尚未注册），仅发布 GitHub Packages；该偏差只对当次生效，后续版本若已注册 npmjs 须按清单双仓库补发。
- `prepublishOnly`（`bun run ci`）含 `test:randomized`，单进程 bun 的 mock 注册顺序敏感导致长期隔离失败（v0.21.24 前基线 276 个、发布时 52 个），本地发布须 `npm publish --ignore-scripts` 跳过钩子，且仅在其余清单验证全绿后使用。

## UI Design Notes
- Card Kit 里的操作按钮要优先按手机窄屏设计；高频、重复出现的选择类按钮文案必须尽量短，`model`/effort 这类选择按钮固定用单字 `选`，不要写成 `选择`、`重选` 等多字按钮。
- 生产路径使用 `WSClient + EventDispatcher` 接收 `card.action.trigger`；需要 3 秒内立即更新 JSON 卡片时必须 return `{ card: { type: "raw", data: newCard } }`，不要 return 裸卡片 JSON 或 `{ card: newCard }`；不要在回调 ACK 前调用 `message.patch` / `feishu.updateCard()`，这会导致客户端闪烁或回滚。确需延时更新时先 ACK，再用回调 token 调 `/interactive/v1/card/update`。

## Runtime Operation Notes
- **macOS Apple Silicon 宿主机 `Blender -b` 并发与 Wired 内存防爆规范**：在 16 GiB 统一内存宿主机上，多会话或批处理脚本并发跑后台 `Blender -b`（Cycles Metal GPU 渲染 / GPU 或 ANE 降噪）会申请不可换出到 Swap 的 Wired 物理内存，双开重场景即可锁死 ~15 GiB 导致缺页活锁并触发 `watchdogd` 90s Kernel Panic 重启。宿主机通过 `blender-guard`（将原版 `Blender.app` 整包无损隔离至 `~/.local/share/blender-guard/Blender.app` 并以合规薄壳 `/Applications/Blender.app` 透明转发，拦截 `/Applications/Blender.app/Contents/MacOS/Blender` 与 `~/.local/bin/blender`，避免原地改名破坏 Hardened Runtime 签名；强制后台串行排队、默认 `-t 8`、`nice +5` 与运行时 `ri_phys_footprint` 熔断）；禁止在 16 GiB 宿主机用 `BLENDER_GUARD_BYPASS=1` 并发跑重度渲染，升级 `Blender.app` 后需重跑 `blender-guard --guard-install` 重新隔离。原理与脱敏示例见 `docs/macos-blender-memory-guard.md` 与 `docs/examples/macos-blender-guard/`。
- **macOS launchd 重启红线（本机实际为 launchd 而非 systemd）**：本机服务为 `gui/$(id -u)/com.supercc168.lodestar`；在获得当前消息明确重启授权后，**唯一允许的重启命令**是直接执行一次 `launchctl kickstart -k gui/$(id -u)/com.supercc168.lodestar`（停机用 `launchctl bootout gui/$(id -u)/com.supercc168.lodestar`）。**严禁使用 `launchctl submit`** 提交一次性重启/检查脚本（如 `restart.sh` / `local.lodestar.*-check.*`）：`launchctl submit` 创建的 job 默认开启 `KeepAlive`（`OnDemand = false`），脚本 `exit 0` 后会被 `launchd` 每 ~10s 自动重拉，形成无限杀-重启死循环；也不得在同一命令里 `sleep` 后校验或绕道包装后台重启脚本。重启中断当前对话属正常现象，恢复后直接用 `launchctl list | grep lodestar`、PID 与 `daemon-YYYY-MM-DD.log` 核实；如发现多余的 `local.lodestar.*` / `com.supercc168.lodestar.restart.*` 任务，立即 `launchctl bootout gui/$(id -u)/<label>` 移除。
- 升级 claude CLI(SDK)前必须核验:`src/claude-agent-process.ts` compactThread 死等的 "Not enough messages to compact" 是 CLI 固定文案,CLI 改文案会让手动压缩 watch 永挂(仅 stop/proc exit 可解);升级后跑一次手动 `/compact` 冒烟确认两分支(compact_boundary / 无需压缩)都能落卡。
- 从 Lodestar 自己承载的对话里执行 `systemctl --user restart feishu-daemon.service` / `lodestar stop` / `restart` 这类会重启或停止当前 daemon 的命令时，工具调用显示 `aborted` 通常只是宿主进程被 SIGTERM 中断了，不代表操作失败。恢复后先用 `systemctl --user status feishu-daemon.service`、`journalctl --user -u feishu-daemon.service` 或 PID/日志确认结果，不要直接向用户汇报“重启未完成”。
- “测试当前改动”“发交互卡片到本群”“先看看效果”默认都属于**非授权**的 live-service 变更理由。除非用户在当前用户消息中明确要求，否则禁止执行任何会影响 `feishu-daemon.service` 或当前 live daemon 的操作，包括但不限于 `stop`、`restart`、`systemd-run` 起替代 daemon、手工 `bun daemon.ts` 接管、修改 service 指向、覆盖 live repo 代码后重启。
- live-service 操作授权不得跨 turn 生效：如果上一个 turn 同时要求“提交、重启”，后续新 turn 只说“提交”“继续”“再改一下”或提出新需求时，必须视为没有重启授权；需要重启时先停下来向用户要新的明确许可。

## Release Checklist
- 细则见上文 `## 验证与发布`、`## 发布凭据与通道` 与 `docs/release.md`；未指定时只升 patch，双仓（npm + GitHub Packages）发布并建中文 Release（结尾附 `Full Changelog` compare 链接），live 服务重启须当前消息明确授权。
