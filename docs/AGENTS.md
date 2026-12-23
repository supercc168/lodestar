# 文档维护

README 保留项目哲学、项目介绍、最短快速开始、常用指令表、附加能力的一句话说明及文档链接。精简时保留项目哲学原文；指令表分列完整指令与缩写/别名，每个指令独立一行，不把不同功能合并。附加能力逐项链接到具体用法。

项目介绍以“项目特色”为标题，用列表描述使用场景与体验，配上具体能力说明。首页指令只列 `hi`、`model`（`md`）、`kill`（`kl`），其余指令放在 `usage.md`。

详细内容按主题维护，事实以源码和测试为准。文件大小限制、生图展示规则、更新机制、配置与开发步骤放在对应文档，不堆进首页。

- `configuration.md`：安装、CLI、运行目录、配置、Agent 更新与源码开发。
- `usage.md`：群内命令、会话、worktree、文件与生图、本机通知。
- `models.md`：账号、模型与 effort、额度、reclaude、OpenRouter 默认列表、通用中转站、DSH 与 GLM 接入、Antigravity CLI。
- `claude-agent-backend.md`：后端实现、模型路由和会话行为。
- `release.md`：发版步骤、工作流入口、凭据位置和常见坑（本机不 publish）。

## Key Files
| File | Description |
|------|-------------|
| `claude-agent-backend.md` | Claude Agent SDK 后端 memo：目标、已确认事实、`AgentProcess` 接口与 `CodexProcess`/`ClaudeAgentProcess` 双后端设计、Claude model profile（GLM / Grok）、SDK 事件到 Session 事件的映射、与 Codex 行为的逐项 parity audit、差异说明和本机 smoke 验证结果。修改 `src/agent-process.ts`、`src/claude-agent-process.ts`、`src/claude-models.ts` 或 `src/glm-usage.ts` 时先读它。 |
| `picoclaw-launchd-daemon.md` | PicoClaw 在 macOS 上用 LaunchAgent 守护的经验：进程职责、plist 关键字段、安装/重装步骤、运维速查与排障清单。 |
| `picoclaw-long-job-notify.md` | PicoClaw 后台长任务「跑完不通知」的根因与修法 memo：`exec background=true` 无完成回调、gateway 无消息注入端点、自带 message/cron/spawn/heartbeat 四条主动通道各自的代价、脚本自推 + 留档 + 定时器补播的链路，以及哪些 picoclaw 操作会覆盖自制文件。配套 `examples/picoclaw-job-notify/`。 |
| `macos-blender-memory-guard.md` | Apple Silicon macOS 宿主机（尤其 16 GiB 统一内存）并发运行后台 `Blender -b` 导致 Wired 锁定物理内存耗尽、触发 `watchdogd` 90s Kernel Panic 重启的根因与 `blender-guard` 透明守护经验（整包无损隔离 + 合规薄壳转发保官方签名与 Entitlements、`fcntl.flock` 串行排队、`host_statistics64`/`proc_pid_rusage` 水位门控与熔断）。配套 `examples/macos-blender-guard/`。 |

## Subdirectories
| Directory | Purpose |
|-----------|---------|
| `examples/` | memo 的可运行配套示例（脱敏、可直接安装）。包含 `picoclaw-job-notify/`（让 picoclaw 长任务跑完主动推回 IM 群的 shell 库 + 补播脚本 + 幂等安装器）与 `macos-blender-guard/`（macOS 宿主机 `Blender -b` 并发排队与 Wired 内存熔断守护脚本 + 原生薄跳板 + 安装器）。 |

- 保留 Codex、Claude Code 订阅、reclaude、GLM、DeepSeek、OpenRouter、通用中转站和 DeepSeek Harness 的支持说明。
- 保留 Codex、Claude Code 订阅、reclaude、GLM、DeepSeek、OpenRouter、通用中转站、DeepSeek Harness 和 Antigravity CLI 的支持说明。
- 只写已实现的行为。删除失效接口、历史方案、重复规则和无法复现的验证结论；不另建产品规范或计划。
- 不记录凭据、真实 session id、群成员或本机配置。临时测试报告、排障流水和某次测试通过数不作为长期文档；维护文档保留可复现的验证方法及适用边界。
- 文字变更检查引用的路径、方法和命令；伴随实现变化时按对应目录指引运行测试。
