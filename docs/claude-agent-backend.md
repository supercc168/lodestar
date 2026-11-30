# 后端与模型路由

[返回首页](../README.md) · [账号与模型](models.md) · [安装与配置](configuration.md)

Lodestar 通过 `AgentProcess` 接口连接 Codex app-server、Claude Agent SDK、DeepSeek Harness 和 Antigravity CLI。`Session` 负责群会话、消息排队和卡片；具体进程类负责协议转换。主会话和委派 Agent 共用 `agent-launch.ts` 的启动入口。

## Confirmed Facts
- 不能使用 `claude -p` 作为每轮一次的命令。
- Claude Agent SDK 的推荐长驻模式是 `query({ prompt: AsyncIterable<SDKUserMessage> })`，它会启动一个 Claude Code SDK transport 进程，并通过 `--input-format stream-json` / `--output-format stream-json` 做双向流。
- 本机 SDK 长驻探针已验证：同一个 `query()` 后端可连续处理多轮 user message，并保持同一个 `session_id`。
- SDK 在没有第一条用户输入时不会发 `init`；收到第一条 input 后才返回 `system/init`。
- 本机 Claude Code 已可用，当前上游由用户侧配置路由到 GLM-5.3。SDK 需要 `settingSources: ['user']` 才会读取用户配置。

## 进程与会话

- `CodexProcess` 继续负责 GPT / Codex app-server。
- `ClaudeAgentProcess` 负责 Claude Agent SDK streaming input。
- `model` 命令展示固定档位（现状，见 `src/session-model.ts` 的 `FIXED_MODEL_CHOICES`）：
  - `claude:fable`（Fable 5）/ `claude:opus`（Opus 5）：官方登录档位，直传 `claude-fable-5` / `claude-opus-5`，走用户 Anthropic 登录态，绝不注入 API key，effort 锁 max。
  - `claude:glm`：第三方 API 路由，token 配在 `[claude.models.glm]`，spawn 时注入 `ANTHROPIC_*` env，effort 跟随 config（如 xhigh）；未配 token 时 picker 可见但选择被拦截。
  - `claude:grok` / `claude:grokcc`：Wuhen / CatCodex 的 Grok Anthropic Messages 路由，统一由 Claude Agent SDK 启动；无痕档锁官方最高 `xhigh`，CatCodex 档锁网关兼容 `xhigh`，并都设置 `thinking: disabled` 以关闭 Claude 专属 adaptive 控制。
  - `codex`（GPT-5.6 Sol）：Codex app-server 后端，内建档 effort 锁 `max`；`[codex.models.*]` 可提供非 Grok 的第三方 API 档位。
  - `claude:deepseek`（2026-08-13 复活）：DeepSeek 官网 Anthropic 兼容端点（`[claude.models.deepseek]`），主力 `deepseek-v4-pro[1m]`，haiku/子 agent 锁 `deepseek-v4-flash`，effort 锁 `max`；详见 `DEEPSEEK_V4_PRO_INTEGRATION.md`。
  - （早期的 `claude:default` 已随二元化 / per-model 路由下线。）
- 持久化模型选择扩展为 provider-aware，旧数据默认视为 Codex。
- 会话 resume id 也按 provider 分开保存，避免 Claude session id 覆盖 Codex thread id。
- `[[askusr: ...]]` 是 Codex 专属 host marker；Claude 不消费这个 marker，Claude 需要问用户时走 SDK 自己的 `AskUserQuestion` / `request_user_dialog` 路径。

| 行为 | Codex | Claude Code（含 reclaude、GLM、DeepSeek、OpenRouter、中转站） | DeepSeek Harness |
| --- | --- | --- | --- |
| 进程 | `codex app-server --listen stdio://`，通过 JSON-RPC 通信 | SDK `query()`，通过 `AsyncIterable<SDKUserMessage>` 连续输入 | Node 子进程，通过 Cordis stdio 桥接 |
| 初始化 | 等待初始化和 thread 启动事务完成 | 首条输入才触发 `system/init`；启动时只检查早期错误 | `session/open` 完成原生会话创建或恢复并落盘 |
| 恢复与分叉 | `thread/list`、`thread/fork(lastTurnId)` | 同目录 transcript、`forkSession`、`resumeSessionAt` | 原生持久化服务，以事件序号作为 checkpoint |
| 澄清提问 | `item/tool/requestUserInput` | `canUseTool` 中处理 `AskUserQuestion` | `user-questions/request` |
| 主动压缩 | `thread/compact/start` | 向 streaming input 发送 `/compact`，等待 `compact_boundary` | 原生 compaction 服务与事件 |
| 后台任务 | app-server collab 子 Agent 事件 | SDK `task_*` 事件 | 原生子 Agent 与工具事件 |

会话引用包含 provider、原生 session id 和 cwd。各后端分别保存恢复记录，切换后端不会共用同一段上下文。Claude fork 在首条输入前持久保存启动意图，获得新 session id 后才清除；历史会话通过原生 fork 接入新群，避免两个群写同一个会话。Antigravity CLI 本身不能分叉，`rs` 选中的历史会话在本群就地续接，已被别的群使用的会话拒绝续接（见下文 Antigravity CLI 后端）。

主动压缩没有固定完成时限，以完成事件为准，进程退出或报错时失败。Claude 只有原生 `compact_boundary` 算压缩成功，普通 `result` 事件不能代替完成通知；其他原生结果都会结束等待：`Not enough messages to compact` 或 `No messages to compact` 视为无需压缩，原生返回的取消、跳过或失败文本按失败显示，等待期间的错误 `result` 和进程退出立即失败。压缩期间收到的 `stop`、`kill`、`restart`、`clear` 会先中断压缩，用户可见行为见[群内命令](usage.md#群内命令)。

## Claude Model Profiles
内置档位位于 `src/claude-models.ts`:官方 `fable`(Fable 5)/ `opus`(Opus 5)走用户的 Anthropic 登录态、绝不注入 API key;`glm`、`grok`、`grokcc` 是第三方 API 路由，token 在 `config.toml` 对应的 `[claude.models.*]` 配置。也可在 `config.toml` 覆盖档位或加新档位:

```toml
# 新群默认档位(可选;不写则默认 fable 登录档位)
[claude]
default_model = "glm"

# GLM 第三方路由:base_url + auth_token 只注入该档位,不碰官方登录档位
[claude.models.glm]
base_url   = "https://open.bigmodel.cn/api/anthropic"
auth_token = "<GLM API key>"
model      = "glm-5.3"      # 直连智谱,1M 上下文(lodestar 注入 MAX_CONTEXT_TOKENS)
effort     = "max"            # GLM-5.3 最高思维;官方登录档位锁 max

[claude.models.grok]
base_url   = "https://api.wuhen-ai.com"
auth_token = "<Wuhen token>"
model      = "grok-4.6"
effort     = "xhigh"

[claude.models.grokcc]
base_url   = "https://catcodexapi.com" # Claude SDK 使用根地址，不追加 /v1
auth_token = "<CatCodex token>"
model      = "grok-4.6"
effort     = "xhigh"
```

模型路由的真相源是 `config.toml` 的 `[claude.models.*]`(第三方 per-model token 路由):`ClaudeAgentProcess.buildSpawnEnv` 只在 GLM 一类 API 档位 spawn 时注入 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`,官方 Fable 5 / Opus 登录档位保持干净凭据基线。随后两类档位都会设置 `GSD_RUNTIME=claude`。第一方登录档按飞书当前选定主力注入子 agent alias：选 Fable 5 → fable/opus/sonnet 全为 `claude-fable-5`、haiku=`claude-sonnet-5`；选 Opus 5 → fable/opus/sonnet 全为 `claude-opus-5`、haiku=`claude-sonnet-5`（选 Opus 不注入 Fable，选 Fable 不注入 Opus）；第三方 API 档则把四个 alias 全部锁到当前 profile.model,避免官方 Claude id 泄漏到兼容端点。`[claude.models.*]` 的字段仅认 `display_name / description / model / base_url / auth_token / api_key / route / effort` 以及扁平 `env_<NAME>`；第三方档即使在 config 中分开声明四种 alias,也会在 spawn 边界收敛为当前 model。**别把第三方 env 写进 `~/.claude/settings.json`**:SDK 经 `settingSources:['user']` 会加载它、污染登录档位;`[claude.env]` 仅作可选 escape hatch。

Grok 只属于 Claude backend。[xAI 官方 reasoning 文档](https://docs.x.ai/developers/model-capabilities/text/reasoning)规定 Grok 4.6 effort 为 `low` / `medium` / `high`(默认) / `xhigh`——`xhigh` 是 Grok 4.6 新增的官方最高档(4.5 只有 low/medium/high)。无痕路由按官方最高 `xhigh` 启动；CatCodex 的 Anthropic 网关在 `high` 下可返回纯文本并忽略工具调用，而 `xhigh + thinking: disabled` 连续完成 raw 强制工具选择及 SDK `tool_use/tool_result`，因此 CatCodex 档位锁定 `xhigh`(4.6 起与官方档恰好一致)。两路的 `thinking: { type: "disabled" }` 都只为避免兼容端点接收 Claude 专属 adaptive-thinking 协议，不关闭 Grok 自身 reasoning。失败仍以原始错误暴露，不静默换模型/provider。任何 `[codex.models.*]` 中真实 model id 为 `grok-*` 的 profile 都不进入 picker/TokenSource，Codex spawn 边界也会直接拒绝；旧 `codex:grok*` 持久选择恢复时迁到同名 Claude 档位。

可执行文件解析:`resolveClaudeExecutableConfig({ apiRoute })` 默认自动查找 `claude`(`~/.local/npm-global/bin` → `~/.local/bin` → PATH → SDK 自带)。`config.toml` 设 `[claude].bin`(支持 `~`)可显式覆盖,路径不存在时 `sendInitialize` 直接抛错,不静默回退。若配置的是 Unix `reclaude`,Lodestar 不把它直接传给 SDK(直接传会退回 CLI stream-json,丢失 dialog/control 协议),而是给 SDK 提供的 native command 建一个临时 PATH shim,再由 reclaude 注入 proxy/CA 后查找这个 `claude`;日志为 `executable=config-reclaude-sdk-native:<路径>`。**关键:第三方 API 路由(GLM/Grok 等,`route:api`)会强制绕开 `[claude].bin`、使用 SDK 自带 native 入口** —— reclaude 的 gateway 会把注入的 `ANTHROPIC_BASE_URL` 劫持回官方 Anthropic,第三方 model id 在官方 deployment 上不存在。官方登录档位走 reclaude + SDK native shim,第三方走 SDK native 直连端点。

SDK `model`:官方档位直传 `claude-fable-5` / `claude-opus-5`;第三方档位把 profile 的上游 id 交给 SDK native 入口,配套 `[claude.models.*]` 注入的 `ANTHROPIC_BASE_URL` 打到对应 Anthropic 兼容端点。reclaude 只负责官方登录档位的代理/证书注入,不再替代 SDK transport。早期把 `ANTHROPIC_DEFAULT_*_MODEL` 写入全局 settings/env 的做法已废弃:启动 env 会先清掉 Fable/Opus/Sonnet/Haiku 四个 alias,随后按飞书选定主力(第一方)或当前第三方 profile 重新注入。

第三方 Claude API 档位可用 `bun scripts/claude-stream-probe.ts claude:<slug>` 做隔离兼容性检查。探针不会发送飞书消息或复用生产 session；它核对飞书选择对应的 profile model 是否原样进入 SDK init，并验证原始 SSE content-block 顺序、强制 tool choice、text/tool-use/tool-result 全链路。非 Grok 档还要求 thinking 与工具前文本；Grok 复用生产兼容参数，允许无 thinking block 以及合法的 tool-first 顺序。探针非零退出表示端点本次未满足 Claude Agent 工作流，Lodestar 不得静默改用其它模型。

## 账号和模型

Token Source 管理账号凭据、模型目录、启动环境、默认模型、effort 和额度。内置来源如下：

| 来源 | 配置和模型目录 |
| --- | --- |
| Codex subscription | 使用 Codex 登录态，模型来自 app-server `model/list` |
| Claude Code 订阅 | `claude-sub` 复用本机原生订阅登录态；通过 SDK `accountInfo()` 确认账号，`supportedModels()` 读取模型和 effort，与第三方来源独立共存 |
| reclaude | 本机找到 `reclaude` 命令即启用，`[token_source.reclaude]` 可选；登录与组织由 reclaude 管理，每次目录刷新经 reclaude 启动 control-only 进程，同时读取原生模型目录和 `/usage` 额度 |
| GLM Coding Plan | `[token_source.glm]` 或本机 Claude settings；模型来自兼容端点，可补录已验证模型 |
| DeepSeek | `[token_source.deepseek]` 或本机 Claude settings；模型来自兼容端点，可补录已验证模型 |
| OpenRouter | `[token_source.openrouter]` 或本机 Claude settings；默认精选六个家族最新版（含 Gemini Flash、MiMo Pro），账号目录验证能力，MD 面板维护显隐 |
| 通用中转站 | `[relay.<site_id>]`；`anthropic` 站点用于 Claude Code，`openai` 站点提供 Codex 和 DeepSeek Harness 两个来源视图 |
| DeepSeek Harness | `[token_source.deepseek-harness]`；模型、effort 与上下文容量来自当前安装的 DSH 原生目录 |
| Antigravity CLI | 本机找到 `agy` 命令即启用，`[token_source.agy]` 可选；登录与 API Key 由 agy 自己管理，模型与档位来自 `agy models`，额度来自只读的 `agy -p /usage` |
| DSH GLM Coding Plan | `[token_source.dsh-glm]` 或复用 `glm`；账号接口返回模型，DSH 原生适配器提供能力和推理档位 |

Claude 订阅统一由 `claude-sub` 管理登录验证、模型目录和额度，在 `md` 中选择“Claude Code 订阅”。

`claude-accounts.ts` 管理默认及按 `hi 备注` 首次收录的账号元数据，原生登录由用户手动完成；来源内部使用独立账号视图、模型目录和额度缓存。MD 汇总可用账号目录，启动时再校验实际选中的账号；默认账号未登录不会遮住已收录的可用账号。`claude-account-selection.ts` 只在启动时选号，不负责耗尽轮换；主会话和 `lodestar-agent run` / `follow-up` 的 Claude 订阅 worker 都按额度余量自动选号（worker 计入主会话的实时负载，恢复会话时原账号仅在全部耗尽时优先），选中的账号、额度和启动时各账号额度写入运行结果。主会话首次提交输入前完成原生身份验证，账号实际变化会使旧模型/额度缓存失效。

委派 Agent 的 Claude 订阅身份由 `agent-identities.ts` 收窄：`claude-sub` 来源只把 `opus` 别名放进 `identities`，档位取上游声明与 `medium` / `max` 的交集，默认 `medium`；其他订阅模型进入目录的 `resumeOnly`，不对外列出，`agent-service.ts` 只在续接其原生会话（`follow-up` 或 `--session`，且身份与原会话一致）时允许命中，新 run 指定它们会报错并给出 Opus 身份 id。显式 effort 不在两档内报 `claude-sub 仅支持 medium / max`。`max` 经 SDK `effort: 'max'` 变成 Claude Code 的 `--effort max`，是 CLI 的最高命名档，不映射成 `ultracode`。主会话模型选择不受影响。

委派 Agent 的 worker 指令（`agent-skill.ts` 的 `PROJECT_AGENT_INSTRUCTIONS` / `DELEGATED_AGENT_INSTRUCTIONS`，所有 provider）写明：Claude 订阅只在本机、用主人自己的订阅使用，仅 Opus medium / max，并发由 Lodestar 限额（无号可接时 `CLAUDE_SUB_FULL`），遵守 Claude 用户协议；Claude 订阅 worker 内不再经订阅来源向下委派（`agent-service.ts` 以 `CLAUDE_SUB_NESTED` 拒绝），嵌套调用改用其他来源。worker 指令不注入飞书通道约定（开场白、`[[send:]]` 交付标记、`# desc:` 展示约定）。并发上限（默认全局 4、每号 2）、接单预占、5h ≥80% / 周 ≥90% 阈值与撞车锁排队都在 `agent-service.ts` / `agent-admission.ts` 的接单路径上执行。

新增备注账号持久化经过 `authenticating`、`syncing`，首次 Skills/插件同步及共享历史准备完成后才进入 `ready`。认证后保留同一个 control-only 进程等待同步，最长 120 秒；普通模型、额度查询和任务启动只接受 ready 账号，已有默认账号会话继续运行。失败记录为 `sync_failed`，保留原因和重试时间，用户通过 `hi 备注` 显式重试；不随每分钟额度刷新重启同步进程。中断后保留未完成状态，旧版 `enrolling` 记录仍可通过显式收录恢复。原生控制查询不提交用户输入，但初始化仍会触发云同步，因此不能在首次认证完成后立即关闭进程。

`claude-sync-warmup.ts` 核对原生身份对应的账号桶，要求 Skills 和插件各自有成功轮次标记、清单所列文件落地、待处理项和暂存目录清空，且连续两次间隔至少 5 秒的检查保持一致。原生复用此前成功轮次时，允许认证桶与启动前已完成快照完全一致；空远端集合有成功标记即可完成，不要求与默认账号技能集合相同。用户设置或本次启动设置显式关闭相应云同步时跳过该通道；缺目录、服务端未开放同步或未知文件格式不能推断为关闭，缺少完成证据仍超时报错。当前 SDK 无公开同步完成事件，检测依赖原生落盘标记，后续原生格式变化需适配。

`session-activity.ts` 按实际存活的 Claude 订阅进程与账号绑定统计会话：执行中或最近 30 分钟收到用户消息即为活跃，启动、等待回答、排队和后台任务也计入；同群去重，当前待启动群排除后再加一。消息时间持久化，重启后可恢复近期活跃判断，不保存消息内容。

`claude-quota.ts` 以完整 5h 额度为一份，所有账号统一：普通完整周窗口、OAuth 及模型专属周窗口为 10 份，Fable 专属周窗口为 5 份（总周的一半）。接口返回 `five_hour: null`（或没有该字段，且聚合 `limits[]` 没有 `session` 桶）表示这个账号已经取消 5 小时限额，按周额度单窗口处理，不补 0%、不补窗口时间，也不显示 `MISS`；`limits[]` 明确列出 `session` 时仍按缺值 `MISS`。5h、总周及实际返回的 OAuth、当前模型专属窗口均参与约束；缺值、重复、无效或过期重置时间均为 `MISS`，Fable 模型缺少唯一专属周也不参与选号。账号余量取这些窗口中最小的剩余份数。Fable 与其他模型分开分配：Fable 模型同时受总周和专属周约束；其他模型在距总周重置超过 2 天时，总周剩余中相当于 Fable 尚未使用份额的部分只按四分之一计入余量和节奏（`own = max(0, 剩余 − 预留)`，`room = own + 0.25 × (剩余 − own)`），距重置不超过 2 天释放预留。预留只依据接口实际返回的唯一 Fable 专属周窗口，缺失时不猜测；仍在预留期但专属周重复或数值无效时同样按 `MISS` 排除，专属周已用完时不再预留。折价只会降低排名，随余量连续变化、不分档，预留也不会使账号耗尽。任一适用窗口已用满才是真实耗尽，不参与正常选号，同时给出 `recoversAt`：全部用光窗口中最晚的重置时间（缓存里已过期的时间照用），任一缺失则为 `null`。通过模型和档位校验的账号全部真实耗尽时，`claude-account-selection.ts` 沿用恢复会话的原账号（须在耗尽账号中），否则选 `recoversAt` 最早的耗尽账号，`null` 排最后，同值按账号列表顺序（默认账号在前）。

令已有活跃负载单位为 `N`（每个活跃会话算一份，会话里运行中的原生子 Agent 每个再算一份）。每个适用窗口的节奏为 `room / span`，`span` 取距重置小时数且至少 1 小时（请求是突发的，快重置的窗口仍须撑一小时）：5h 窗口 `span = clamp(小时数, 1, 5)`，跟上节奏（已用比例不超过已过时间比例，也不超过 80%）的窗口都与满窗同分；尚未启动的窗口（`claudeFiveHourUnstarted` 识别读取时的估算）按 `span = 5`、到期时间为当前时间加 5 小时计，不因快照变旧而显得紧迫；有 5h 窗口的账号逐窗花周额度，周类窗口 `span = clamp(小时数, 1, 24)`，周额度须够按满窗节奏撑过一天或撑到重置，距重置一天以上时剩不到 4.8 份即降权，5h 窗口有余量、周额度够用时这类账号一般排在只有周额度的账号之前；没有 5h 窗口的账号周类窗口 `span = max(小时数, 1)`，离重置远或快用完的周额度节奏低。账号节奏 `pace` 取各窗口最小值，`score = min(pace, 0.2) / (N+1)`：每次启动最多按每 5 小时一个满窗计，因为会话在窗口或周重置后仍留在原账号继续消耗，快作废的额度最多与满窗并列，不能把新任务都吸走。`compareClaudeQuota` 依次比较：分数降序、活跃负载升序、`pace` 降序（额度更需要尽快花掉的优先）、到期时间升序（有 5h 窗口取其重置时间，否则取该模型实际生效的周额度重置时间）、余量降序，其余保持账号列表顺序；不按有无 5h 窗口、重置先后或是否动用 Fable 预留整组排队。这里不预测任务用量，也不设 `fits`/`pressure`（Fable 预留按距总周重置不超过 2 天释放）；计算不改真实额度，显式指定账号不经过这套自动排序。

各账号共享默认目录下的 `projects`、`tasks`、`file-history`、`plans`，凭据与账号设置各自独立。`claude-session-lease.ts` 按共享历史真实路径和原生 session ID 管理 daemon 内的写入互斥：新会话和分叉先分配原生 UUID，恢复沿用原 ID，分叉在原生初始化完成前还保护源会话。只有确认原生进程退出才释放写入权；纯账号/模型/额度控制查询不取得写入权，不允许提交用户任务。历史路径按实际 cwd 归一化，兼容长路径编码及原生项目目录名覆盖。

`model` 按 Claude Code、Codex、DeepSeek Harness、Antigravity CLI 分组，组 ID 由 `ELEMENTS.modelAgentGroup` 生成。两个 Agent 下的 DeepSeek 来源都显示为 DeepSeek，协议 id 保持不变。选账号后进入模型列表；多个档位才展示 effort 卡，只有一个档位时直接应用，获取失败显示 `MISS`。同 provider/source 的切换调用 `setModelSettings`：Claude 和 DSH 从后续 turn 使用，Antigravity 经 `session/set_model` 不换进程即生效（执行中则在下一轮之前下发），Codex 保存选择并在重启进程后应用。跨 provider/source 或需要变更项目启动配置时，只能在空闲状态更换进程。

OpenRouter 保持自己的精选模型规则。通用中转站只按站点协议读取 `/v1/models`，每个站点按其协议生成可用 Agent 来源；`openai` 站点的 Codex 与 DSH 视图共享 Key 和地址，但分别使用 Responses 与 OpenAI Completions。

`tokenSourceRuntimeModel(s)` 使用完整能力目录，隐藏不修改会话、`model`、`effort`、slots 或启动配置指纹。`model_custom_remove` 只删除补录项，拒绝删接口项；删除前要求会话不再选用该项，并清理默认模型和 slots 的悬空引用。补录/删除和显示/隐藏均串行写配置，旧面板失效。

大模型目录每页 20 项，`model_page` 回调携带 `panel_id`、`source_id`、`page`，只使用服务端保存的目录快照并校验页码。切页后只接受当前页的模型选择；过期面板拒绝操作。

`md` 等待模型目录刷新完成后生成账号卡。刷新开始会清空能力数据，不能先取此时的空数组生成“0 个模型”卡片；失败状态显示 `MISS`，用户明确清空的就绪列表才显示零项。面板记录实际 `message_id`，在模型列表、添加目录和分页间保持一致。

活跃、续卡和结束 footer 的模型标识共用 `footerModelLabel`，固定为 `agent · 模型名/effort`，Agent id 小写，模型名剥除 `claude:`、`[1m]`；模型或 effort 缺失时显示对应的 `MISS`。冷启动第 1 个 turn 和启动、重启、恢复状态行例外：模型行后追加本次账号分配结果（`· 账号 Claude·默认`、`· 账号 Codex·备注`、`· 账号 GLM`、`· 账号 <中转站名>`），订阅池尚未选出时写 `账号 Claude·选号中` / `账号 Codex·选号中`，开始回答后与后续 turn 的 footer 恢复上述固定格式。同一个账号也写在冷启动轮卡片顶部的「📥 收到 (N) 🚀」标题里（`🚀 · 账号 …`）：`openTurnCard` 用计划中的分配开卡，`startColdUserTurn` 在进程就绪后按实际绑定原地替换该 `user_input` 面板，普通 turn 的标题只写轮次。footer 的窗口额度保留原格式 `4.1h·7%·[6.9d·17%]`，即重置倒计时与已用百分比，周窗口放在方括号中；Claude 订阅账号没有 5h 窗口时省略该段，只显示 `[6.9d·17%]`，不补 `MISS`。不添加“额度 5h 已用”等标签或月度工具明细。结构化余额通过 `unifiedUsageSummary` 显示 `余额 $…` / `余额 ¥…`，控制台仍可展示完整窗口明细。失败明确显示 MISS。

`[claude.models.<name>].model` 保留旧 `claude:<name>` 路由的解析。账号、显示名和模型目录由 Token Source 管理；Claude 槽位映射使用账号的 `slots`。

## SDK 事件映射

- `system/init` -> `init`
- assistant text block -> `assistant_text` + `assistant_block_stop`
- assistant `tool_use` block -> `tool_use`
- user `tool_result` message -> `tool_result`
- `result` -> `token_usage` + `result`
- `system/compact_boundary` -> `context_compacted`
- `system/model_refusal_fallback` -> `model_refusal_fallback`
- `system/model_refusal_no_fallback` -> `model_refusal_no_fallback`

模型拒答降级:主模型 `stop_reason='refusal'` 后,SDK 重试到备用模型(`model_refusal_fallback`)或无备用模型直接失败(`model_refusal_no_fallback`)。Session 收到后在运行中卡 footer 瞬时高亮提示(8s 后让 Thinking/Writing/Working 相位标签恢复),并在 `closeTurnCard` 把提示注入完成卡 footer 第一行持久留痕(与 `🚨 压缩×N`、`📎 发送文件` 同通道,✅ 状态标保留)。`scope` 区分语义:`session`=主线程换模型波及整个会话 → `🔄 模型降级 A→B`;`local`=子 agent / `/btw` 副问 / 后台 fork 局部降级,主会话模型不变 → `🔄 子任务降级 A→B`;无备用 → `⚠️ A 拒绝,未降级`。`scope` 缺省(老 CLI)归一 `session`,`direction` 非 `retry`(legacy revert/sticky)防御性丢弃,每 turn 只提示首次(幂等)。

权限:Claude SDK 使用 `permissionMode: default`,让 `AskUserQuestion` 能进入 `canUseTool`;其它工具在 callback 内立即 allow,保持原来的全自动行为。Ask callback 挂起并 emit `can_use_tool` 给 Session,飞书按钮回调再通过 `sendPermissionResponse()` resolve。

失败工具保护:SDK 注册 `PostToolUse` / `PostToolUseFailure` 进程内 hooks。连续第 2 次完全相同的工具失败会向模型追加“不要原样重试、重新读状态并换参数/策略”的上下文；provider 通用的 `Session` 指纹检测在第 3 次软中断当前 turn、关闭卡片且不重放原任务。排队真人消息在进程健康时续投，进程退出或开卡失败时保留到下一条普通消息；一次失败、成功工具或不同 input/error 都会重置序列。

Claude 自带 ask 工具接到 SDK `canUseTool`：

- query 配置 `toolConfig.askUserQuestion.previewFormat = markdown`,由 SDK native transport 下发 `AskUserQuestion`。
- 将 dialog payload 规范化成现有 `AskUserQuestion` 卡片的 `questions` 结构。
- 先登记 pending control，再 emit `tool_use` / `can_use_tool`，避免同步回包 race。
- 用户点击选项或群里回复后，仍通过 `updatedInput.answers` 回填给 SDK。

## First Version Scope
- 支持 Claude backend 普通任务执行、工具展示、工具结果展示、打断、停止、重启、模型切换。
- 支持 Claude usage / cost / context window 在 footer 展示。
- 跨 Codex / Claude provider 切换只在空闲或下次启动边界生效；当前 turn 或排队消息存在时直接拒绝。
- `compact`：Codex 走 app-server `thread/compact/start`；Claude backend 借 CLI 内建 `/compact` slash command(其 `supportsNonInteractive=true`,streamInput 下作为 local command 执行),`compactThread()` push 一条 `/compact` user 消息触发,完成后复用 `compact_boundary → context_compacted` 同一套收尾。
- host-side `[[askusr: ...]]` 只对 Codex 生效；Claude 使用 SDK ask，不混用 Codex marker。
- 不重启 live daemon；代码变更后只报告需要重启。

## Claude 启动配置

GLM、DeepSeek、OpenRouter 等来源先清除冲突的 Anthropic 环境变量（含模型角色、OAuth 和云供应商选择），再注入各自凭据；默认读取 `project`、`local` settings。Claude Code 订阅读取 `user`、`project`、`local`，通过进程级 `settings` 覆盖冲突路由和 API key helper，不改本机文件；SDK `accountInfo()` 确认第一方订阅后才向 streaming input 放行用户输入。Token Source 指定的 settings 来源优先；未绑定 Token Source 时才使用项目 `setting_sources`。给注入凭据的来源加上 `user` 会重新引入本机 settings 中的路由。

### Codex 侧行为保持原样

- 启动与恢复：Codex 仍走 `codex app-server --listen stdio://`，仍检查 `codex login`，仍等待 app-server `init` 后把 session 置为 ready；`restart` 仍用 Codex thread id 恢复。
- turn 调度：Codex 的 eager-open、cold-start、mid-turn buffer、OneSecond reaction、stop interrupt、result 后 drain 逻辑保持同一条 Session 路径；不会在当前 turn 中途迁移到 Claude。
- 模型选择：Codex app-server 仍负责校验模型/effort；内建档固定为 `gpt-5.6-sol`/`max`，API 档按各自 profile 的真实 model id 与 effort 启动。
- 卡片与控制台：Codex action value 保持旧形状，不额外带 `provider`；Codex 控制台标题保持原来的 `当前模型`，不显示 `(Codex)`；Codex `agy` 转发按钮默认仍显示 `转 Codex`。
- 使用量与上下文：Codex token usage、context window、manual compact、thread goal、plan delta 事件仍按原 app-server 事件处理。
- 持久化兼容：旧版 `session-resume-map.json` 的 string 值按 Codex thread id 读取；旧版 `session-model-map.json` 的 string/object 若无 provider，按模型名前缀推断，普通 GPT 模型仍按 Codex 读取。

`[projects.<name>]` 的 `cwd` 对所有后端生效；`setting_sources`、`strict_mcp` 用于 Claude，`tools`、`load_project_mcp` 用于 Claude 和 DSH 主会话。Claude 主会话默认发现项目 `.mcp.json`。排除 user settings 的 Claude 会话通过 SDK 本地插件加载 daemon 管理的 Skill，安装内容统一由 `managed-skills.ts` 生成。

- 启动时机：Claude SDK 在没有第一条 user input 前不会发 `system/init`，所以 `hi` 启动 Claude 后不会强等 init；首条消息触发 init 和真实 session id。
- 模型项:Claude 暴露 Fable 5、Opus 5、GLM，以及 Grok 无痕/CatCodex API 档位；登录档位与第三方 profile 各自解析明确的 SDK model id 和环境。Codex 不暴露或启动 Grok。
- resume id：Claude `session_id` 与 Codex thread id 分开保存；切换 provider 不共享上下文。
- compact：Claude SDK 始终没有暴露 Codex `thread/compact/start` 的等价触发接口(0.3.222 仍未);但 CLI 内建 `/compact` slash command 支持 `supportsNonInteractive`,故 `compactThread()` 改为 push 一条 `/compact` user 消息、由 CLI 本地执行压缩,完成后 emit `compact_boundary → context_compacted`,与 Codex 走同一套 `session-compact.ts` 收尾。差异:对话太短时 CLI 回 "Not enough messages to compact." 而不发 `compact_boundary`,watch 的 result 兜底(claude-only)以 no-op 收尾,卡片显示「⚪ 上下文太少,无需压缩」,不干等 120s 超时。
- ask：Codex 的 `[[askusr: ...]]` host marker 不给 Claude 使用；Claude 的 ask 来自 SDK `AskUserQuestion` / user-dialog，仍渲染成同一套飞书问答卡。
`[claude].bin` 可指定包装器，路径无效时启动失败；Windows `.cmd`/`.bat` 通过 shell shim 启动。未指定时使用独立运行目录中的 Claude Agent SDK 默认入口及其自带程序。

### reclaude 启动器

reclaude 来源（用户说明见[账号与模型](models.md#reclaude)）不直接启动 Claude Code，而是通过 SDK 的 `spawnClaudeCodeProcess` 改写启动命令（`src/claude-launcher.ts`），主会话、目录与额度查询共用同一启动器：

- 命令为 `reclaude --org <组织 ID> cli <Claude Code 参数>`。组织 ID 取自最近一次目录刷新选定的绑定，显式传入，避免两次刷新之间切换默认组织导致进程与记录的目录不一致。
- SDK 选定的 Claude Code 可执行文件所在目录被放在 `PATH` 最前，reclaude 因此启动的是 SDK 期望的那份受管运行时，而不是本机另一份安装。SDK 入口不是名为 `claude` 的可执行文件（例如 `[claude].bin` 指向脚本入口）时拒绝启动。
- 环境先清除其他来源的 `ANTHROPIC_*` 变量，`CLAUDE_CONFIG_DIR` 设为 reclaude 数据目录中该组织绑定的配置目录，transcript、`rs` 历史、恢复和上下文用量都读取进程实际写入的位置。组织绑定（设备号）计入进程环境版本，绑定变化后空闲进程在下一轮前替换。
- settings 来源与其他第三方来源相同，为 `project`、`local`，Lodestar 管理的 Skill 通过本地插件加载；目录与额度查询的 control-only 进程使用 `user`。
- 启动器的 stderr 只保留以 `reclaude:` 开头的诊断行（最多 4 行），其余原生 stderr 丢弃，因为交接后它可能包含提示词、路径和账号信息。reclaude 在交给 Claude Code 之前失败时，SDK 只报退出码，Lodestar 把这些诊断行附在显示给用户的错误后面。
- reclaude 与 `claude-sub` 一样按订阅使用处理，在 Agent 身份目录和委派新建/续跑入口中按来源类型排除（`src/agent-identities.ts`）。
- 测试环境（`NODE_ENV=test`）不探测本机真实的 reclaude。

Claude 使用 `permissionMode: default`：普通工具在 `canUseTool` 中放行，`AskUserQuestion` 等待用户回答。不能改成 `bypassPermissions`，否则 SDK 会绕开提问回调。

- 跨 provider 切换只允许在空闲/启动边界执行；当前 turn 或排队消息存在时直接拒绝，避免中途切换改变原 turn 调度。
- 旧后端的迟到 `session_id` / exit 事件不会覆盖当前已选择后端的 `lastSessionId` 或新进程状态。
- Claude 启动前会显式检查 `claude` 可执行文件；找不到时直接启动失败并提示，不让 session 先进入 ready 再异步报错。
- Claude streaming-input 后端在首条用户输入前不会发 `init`；Lodestar 启动 Claude 时只等待短暂同步/早期错误，不再把“无输入所以没 init”当启动失败。
- Claude 使用 `permissionMode: default` 以保留 `canUseTool`;非 Ask 工具由 callback 秒放,`AskUserQuestion` 才进入飞书问答卡。
- Codex 控制台和启动消息恢复原显示，不新增 `Codex ·` / `(Codex)` 这类额外标记。
- Codex 不再调用不存在的 `thread/settings/update`;模型选择保存后只在空闲边界停止并重建进程,有 thread id 时沿用原 thread,无 id 时 fresh start。
- Claude/Codex 的模型选择在当前 turn、启动、排队或另一项重建进行时统一拒绝;空闲切换成功后才允许下一轮使用新 profile。
- 每个 turn 冻结 provider/model/effort 与 usage source;后续 model 点击不会改写旧卡片的 footer、续卡或额度路由。provider 真变化时才清理 turn anchors。
- Claude 的 quota 只对 `claude:glm` 查询 GLM;Fable/Opus 明确显示不适用,Codex 第三方档位不复用 ChatGPT 全局缓存。
- Claude `buildSpawnEnv` 会清理继承环境和 `[claude.env]` 中的 `ANTHROPIC_DEFAULT_FABLE_MODEL`、`OPUS`、`SONNET`、`HAIKU` alias,再按飞书选定主力(第一方)或当前第三方 API profile 注入。
- `[[askusr: ...]]` 处理链路加 provider 守卫，Claude 输出同名 marker 不会触发 Codex host ask 卡或续跑。
- Claude `canUseTool` 接入现有 `AskUserQuestion` 卡片和 `updatedInput.answers` 回填协议，并修复同步权限回包 race。
- spawn prompt 按 provider 分开：Codex 继续收到 `[[askusr: ...]]` 说明，Claude 收到 “使用 AskUserQuestion，不要输出 askusr marker”。
- `agy` 转发按钮在 Codex 下保持 `转 Codex`，在 Claude 下显示 `转 Claude`，实际仍进入同一 session 用户消息路径。
- 对话卡续卡 banner 在 Codex 下保持 `Codex turn` 原文，在 Claude 下显示 `Claude turn`。
- Grok 选择、默认值和旧持久化值统一落到 Claude provider；Codex Grok profile 从 picker/TokenSource 过滤并在 spawn 边界拒绝。
- Grok query 使用路由专属 effort（无痕 `high` / CatCodex `xhigh`）+ disabled Claude adaptive thinking；这只改善兼容率，不掩盖上游 content-block 错误。
Lodestar 每次启动 Claude SDK 子进程时自动设置 `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`，让新版 Claude 及第三方模型继续提供任务清单工具。安装或升级后无需手动修改配置，已有进程需重新启动后生效。任务创建和状态更新显示在会话卡片中，是否使用清单由 Agent 判断，项目 `tools` 限制仍生效。

## OpenRouter

- 来源 id 为 `openrouter`，通过 factory 注册 `openrouter-setup`。默认根地址 `https://openrouter.ai/api`，粘贴的 `/api/v1` 会规范成 SDK 根地址。API key 注入 `ANTHROPIC_AUTH_TOKEN`，`ANTHROPIC_API_KEY` 显式置空，模型 slug 完整透传，不自动追加 `[1m]`。
- 主会话和委派共用 `agent-launch.ts`，将所选模型传给 `spawnEnv`。辅助角色在进程启动时绑定所选模型，可用 `slots` 配置 opus/sonnet/haiku；主模型后续切换不改动进程启动时的辅助角色。
- 默认家族及版本筛选由 `src/openrouter-defaults.ts` 定义，共六个家族，详见[账号与模型](models.md#openrouter)。每 5 分钟目录刷新时按数字版本、发布日期选择最新模型，保留接口 ID；Hy 允许 preview 且同版本优先正式版，其他家族不自动纳入 preview。free、thinking、Flash Lite、ultraspeed 等变体须显式显示。账号目录来自 `GET /api/v1/models/user`，遵循账号供应商、隐私和 guardrail 设置；过滤 OpenAI、GLM、DeepSeek 等被排除厂商、自动路由、非文本输出、无 tools 和 `:batch` 模型。厂商排除也在启动路由和 slot 校验中执行。
- `modelSelection` 保存可见模型 id 和完整允许候选；`models` 只暴露面板可见项。`model_list_open` / `model_add` / `model_remove` 对应接口项显示/隐藏，服务端校验当前页、模式与配置版本。`model_custom_remove` 删除补录记录，不能用于接口项；厂商排除也应用于手动补录。
- `models` 未配置时使用六家族自动精选；显隐以 `shown_models` / `hidden_models` 保存增量，自动精选项同时记录 `family:` 家族键与当前 ID，保持后续版本和已隐藏旧默认的隐藏状态；手动显示的旧版本仍按 ID 管理。已有 `models` 是固定列表，空字符串表示用户主动清空，不能当作未配置。默认模型、effort、slots、Key 及相邻配置节保留；启动和 slots 按完整允许目录验证。上游不再返回的已选项显示 `unavailableReason`，不能启动，但可以删除。
- effort 来自 `reasoning.supported_efforts`，仅暴露 Claude SDK 支持的档位；显式 `null` 表示全部网关档位。没有 effort 选择器的模型使用 `default`，含义是请求不携带 `output_config.effort`，不代表关闭推理，选择模型后直接应用并跳过 effort 卡。其他缺失的默认档位保留 `null`，要求用户明确选择。自动精选家族沿用明确的默认档位偏好；新版本仍需上游声明支持该档位，否则保留 `null`，不自动降档。
- `default` 用显式启动档位配合子进程环境中的 `CLAUDE_CODE_EFFORT_LEVEL=unset`，避免 CLI 为请求补上 effort。`settings.env` 不能替代真实环境，单纯省略 SDK 选项也不成立。显式 `max` 通过 `effortLevel: 'max'` 下发，不能映射成 `ultracode`。
- `modelEnvironmentRevision` 参与进程配置比较。`default` 与显式档位之间切换需要新进程环境，Session 在空闲时保存并恢复原生 session；相同模式继续走 `setModelSettings`。slots 不能混合两种参数模式，避免辅助任务继承不适用的环境。模型切换不触发 daemon 重启。
- 余额直接来自 `GET /api/v1/credits`：`total_credits - total_usage`，USD。权限以实际 HTTP 结果为准；失败显示 `余额 MISS`，不能改用 `/key` 限额、单 Key 累计用量或旧余额。
- HTTP、网络、畸形响应及无效显式配置均报告失败；目录刷新失败后清空旧能力数据，不改用公开目录或另一模型。Claude 进程禁用模型 fallback。`thinking_tokens` 转为实时估计进度，不计入真实 token 用量；空工具名记录诊断并显示 `MISS`。

接口依据：[Claude Code 接入](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration)、[账号模型目录](https://openrouter.ai/docs/api/api-reference/models/list-models-filtered-by-user-provider-preferences-privacy-settings-and-guardrails)、[推理档位](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)、[账户余额接口](https://openrouter.ai/docs/api/api-reference/credits/get-credits)。官方兼容保证限于 Anthropic 第一方供应商，其他模型需另做真实 Agent 会话验证。

## Verification Result
- `bun test`: 112 pass。
- `bun run build`: daemon / setup / stop / update / version 全部 bundle 成功。
- Claude init probe: `sendInitialize()` 后无首条输入时 8 秒内没有 stream `init`；`start()` 已改为短暂等待早期错误后 ready，冷启动首条用户消息会先发 input 再由 SDK 触发 init。
- Claude 模型切换不再依赖 `setModelSettings`:空闲切换会重建 SDK query,忙碌时明确拒绝,避免把未验证的热更新协议当成成功。
- Claude ask smoke: `claude:glm` 启动时 SDK 日志显示 `model=opus`；实际触发 `AskUserQuestion`，自动回答后 assistant 输出 `DONE`，`result subtype=success` 且 `is_error=false`。
- smoke 结束时本机 Claude 插件的 `SessionEnd` hook 在 stderr 报 `/bin/sh` ENOENT；`/bin/sh` 本机存在，turn 已成功完成。该警告来自外部 Claude 插件 hook，不属于 Lodestar ask/model 路径失败。

2026-07-29 Grok Claude-only 路由验证：

- SDK 固定 `@anthropic-ai/claude-agent-sdk@0.3.220`（内置 Claude Code `2.1.220`），本机全局 Claude Code `2.1.201`。同一套已安装 SDK 对 CatCodex 既完成过完整 tool-use/tool-result，也出现过 `Content block not found`，故不能归因于一个确定的本机版本不兼容。
- `claude:grok`（Wuhen）用官方 `high + disabled` 时，原始协议与 SDK 均完成 text/tool-use/tool-result，工具内观测到 `CLAUDE_EFFORT=high`，`rawPassed/sdkPassed/passed` 均为 true。
- `claude:grokcc` 使用 `https://catcodexapi.com` 根地址 + `grok-4.5`；`/v1` 会让 SDK 报模型不存在/无权限，直接请求内部 `grok-4.5-build-free` 又得到 503。`high + disabled` 连续两轮均只返回文本、没有 SDK tool-use，其中一轮连原始强制 tool choice 也未兑现。
- Claude SDK 类型说明：`high` 是通用深度推理默认档；`xhigh` 官方只对指定 Claude 模型原生生效，其他模型通常回退到 `high`。但 CatCodex 网关对这两个入参产生了可观测的工具行为差异，因此该路由保留 `xhigh` 作为传输兼容参数，而不是把它解释为 xAI reasoning 档位。
- CatCodex 的 `xhigh + disabled` 连续两轮均确认 `queryEffort=xhigh`、`queryThinking=disabled`，原始强制 tool choice 与 SDK text/tool-use/tool-result 全链路通过；Wuhen 的 `high + disabled` SDK 工具闭环也通过。两条流仍可看到 thinking，符合 Grok 4.5 reasoning 不能关闭的官方语义。
- Grok/TokenSource/Session 定向测试 `13 pass / 0 fail`，全部发布产物构建成功；全量 `bun test` 为 `942 pass / 1 fail`，唯一失败是未修改的 `install/yiui-gsd/yiui-gsd.test.ts` mtime 亚毫秒精度断言（目标文件系统截断为整数毫秒），与既有基线一致。

## Codex API 档位（`[codex.models.*]`）

Codex 侧的 per-slot API 路由,与 `[claude.models.*]` 同构(见 `src/codex-models.ts`)。每个非 Grok 的 `[codex.models.<slug>]` 声明一个第三方 OpenAI 兼容端点(`base_url` / `wire_api` / `api_key` 或 `requires_openai_auth` / `model` / `effort`)。飞书面板出现 `codex:<slug>` 档位;`session.spawnAgent()` 经 `codexSpawnOverrides()` 把它解析为 `codex app-server -c model_provider="lodestar_<slug>" -c model_providers.lodestar_<slug>.*=…` 覆盖 + `LODESTAR_CODEX_<SLUG>_KEY` env 注入。`model_provider` 用 `lodestar_<slug>` 前缀隔离用户全局 `[model_providers.*]`;thread/start 的 `model` 是档位声明的真实模型 id(非 `codex:<slug>` 路由 key)。内建 `gpt-5.6-sol` 是登录/默认档,不注入 provider 覆盖、继承用户全局 `~/.codex/config.toml`;其 GSD 子 agent 静态策略统一 bake 为同一 Sol。未配置的 API 档位在 `onModelEffortSelect`/`normalizeFixedModelSelection` 被拦截/回落 `gpt-5.6-sol`(复刻 GLM 守卫);API 档位在 `start()` 跳过 `isOpenAIChatGPTAuthenticated()` 预检。

Grok 是唯一的强制 Claude-only 例外：不要再写 `[codex.models.grok*]`。`bun scripts/codex-responses-probe.ts codex:<slug>` 只用于其它 Responses profile，并会拒绝真实 `grok-*` model id。

## DeepSeek Harness 原生后端

`DshProcess` 使用当前安装的运行目录启动 Node DSH 子进程，以 `sdk` profile 加载 `dsh-bridge` Cordis 插件，替换默认 SDK JSON-RPC server。启动补丁先读取所装 `@deepseek-ai/dsh-sdk-app/cordis.patch.yml`：profile 已自带 ask-user 工具时不再插入同插件（重复注册会让 DSH 启动失败），读取不到时保留插入以兼容旧版。0.2.2 起模型接入链需要的 credentials 服务保持启用，凭据仍只由 Lodestar 注入的环境变量提供，不写登录态。Lodestar 的 stdio 协议只承载控制和事件；Agent 循环、工具执行、持久化及子 Agent 由 DSH 管理。

Agent 运行依赖由 `src/agent-updates.ts` 独立安装，更新命令、自动更新开关、版本目录和失败处理见[安装与配置](configuration.md#agent-更新)。DSH 子包的 dist-tag 可能不同步，因此从主包最新版本递归读取 dependencies/peerDependencies/optionalDependencies，整族安装该次动态选中的版本。不存在兼容版本白名单；不兼容直接报告并后续适配。`dsh-bridge` 被放入选中运行目录，从同一依赖树加载，握手版本来自实际 package.json。开发依赖和 Bun 锁文件只是本地测试快照，不限制生产更新。普通安全 overrides 同时用于独立运行目录，tarball 验收真实执行更新器、包审计和原生查询。

- `session/open` 完成原生 create/resume/fork 并 flush 后才公布恢复点。`rs` 通过原生持久化服务列出同工作目录会话；`fk/bk` 使用 `turn/end` 的事件序号作为 checkpoint，原生日志验证并加载分叉历史。
- 实时文本来自 `agent/assistant-stream`，工具和计划来自会话事件。进入 idle 后等待持久化完成，再用真实 `turn/end` 原因结算；认证失败、token 耗尽及驱动异常均向调用方报告。
- 模型给出的工具参数不是合法 JSON 对象时不结束会话：工具输入按 `{ raw: <原文> }` 展示，由 DSH 返回自身的工具错误，本轮继续。启动失败时删除已创建的临时启动目录。
- 子工具返回的内容块数组先转换为委派面板内的步骤摘要；不能按字符串直接处理。致命桥接错误会把未结束的子任务标记失败，并将进程退出作为异常向用户报告。
- 提问通过 `user-questions/request` 停驻，复用飞书问答卡；回答按原始 question id 返回。主动和自动压缩使用 DSH compaction 服务与事件。
- 模型与 effort 更新在下一轮应用，同一轮的工具续跑保持当前路由。`off` 是 DSH 原生推理选项。
- `dsh-glm` 接入 Coding Plan 的 `/api/coding/paas/v4/models` 与 `/chat/completions`。显式配置优先，否则复用已有 GLM 账号；凭据变化参与 `spawnRevision`。`dsh-runtime` 通过私有 composition patch 启用原生 `llm-pi-ai` 的 `zai-coding-cn` / `zai` 路由并关闭 DeepSeek 适配器，patch 仅记录环境变量名，不写明文 Key。
- GLM 可选列表来自账号接口并合并手动补录，通过 pi-ai models 配置提供请求档位，`supportsReasoningEffort` 明确启用所选档位的传递；本地安装目录未收录的新模型也能使用。`LODESTAR_DSH_*` 控制路由，跨来源先清除冲突环境，不能复用旧的 DeepSeek 凭据或默认模型。
- 每个进程默认读取项目 `.mcp.json` 的 stdio/HTTP MCP，并加载 `.agents/skills`、`.dsh/skills` 和 Lodestar 管理的 Skill。项目 `tools` 和 `load_project_mcp` 对 DSH 生效。
- 图片 MIME 由文件字节识别。飞书下载的 JPEG 可能使用 `.png` 文件名，不能据扩展名声明编码；无法识别的图片明确报错。
- 运行状态保存在 `src/paths.ts` 的 `DSH_HOME_DIR`。不读取用户 DSH settings 或凭据文件；`DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL` 由选定账号显式注入。默认 telemetry 插件不加载。
- 委派 worker 与原生子 Agent 均保留继续派工能力。Lodestar 调用上下文通过原生 ShellEnv 传给当前 Agent 及其后代，Agent CLI 使用它保留项目、对话 ID（`chat_id`）和任务归属。
- 中断使用不可变原因对象，避免 Node fetch 附加 `stack` 属性后破坏 DSH 的无损 JSON 日志校验。关闭先回收 Agent，再通过协议、stdin EOF 与精确子进程终止确认退出。

需要 Node 22.19+（22.x）或 Node 24+；`[token_source.deepseek-harness].bin` 指定 Node 路径。DSH 是开发者预览版，升级依赖时须同步检查桥接协议并运行原生集成测试。`src/dsh-process.test.ts` 使用真实运行时和本地模拟模型/MCP，不连接飞书或付费 API。

接口依据：[GLM Coding Plan 快速开始](https://docs.bigmodel.cn/cn/coding-plan/quick-start)、[DSH 模型供应商配置](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md)。

## Antigravity CLI 后端

`AgyProcess`（`src/agy-process.ts`）经官方 ACP 服务（`agy acp`，客户端在 `src/agy-acp.ts`）驱动本机安装的 Google Antigravity CLI（`agy`）。Lodestar 只调用这个命令：登录（OAuth）或 API Key 模式由用户在 agy 里自行配置，Lodestar 不读取、不写入、不注入其凭据或设置，也不安装、不更新 agy。用户说明见[账号与模型](models.md#antigravity-cli)。

| 方面 | 行为 |
| --- | --- |
| 启动 | `agy acp --dangerously-skip-permissions`，工作目录为会话目录，环境经 `agent-env.ts` 清洗后原样传入；自动放行工具与 Lodestar 运行 Claude 的方式一致。stdin/stdout 是换行分隔的 JSON-RPC 2.0。握手：`initialize`（不声明 fs/terminal；允许用户输入时声明 elicitation 表单能力）；续接接着 `session/resume`，新会话的 `session/new` 推迟到第一条消息之前（实测不发消息的 `session/new` 也会在 agy 里留下空会话），之后 `session/set_model`。两者都带 `cwd`、项目 MCP 与系统提示追加，结果里的账号档位（如 `Google AI Ultra`）交给额度显示。认证失败、续接读不到会话、未知模型都明确报错，附登录/地区提示 |
| 模型 | `session/set_model` 只传 `agy models` 实际列出的 slug（档位写在 slug 里），补录模型原样传 ID |
| 项目 MCP | 与 Claude、DSH 一样读 `<工作目录>/.mcp.json`（项目配置 `loadProjectMcp = false` 时不读），新建、续接都作为 `mcpServers` 传入：stdio 服务转成 ACP 形态（env 转为 `[{name, value}]`），工具以 `mcp_<服务>_<工具>` 出现；http/sse 只在 agy 声明支持时传入，否则与文件读不出、格式错误一样明确报错，不悄悄丢掉项目工具 |
| 输入 | 每条输入是一次 `session/prompt`：正文加附件的 `[file: 绝对路径]` 行；正文或附件引用的图片（按文件头识别 png、jpeg、gif、webp，单张不超过 15 MB）另附 image 块，模型可直接看图。ACP 只展开它通告的命令（`/compact`、`/plan` 等），以 `/` 开头的普通消息（路径、`/model`）实测按正文处理 |
| 初始化 | 握手完成即可接收输入并发 `init`。新会话在第一条消息时才建立并公布会话 ID（之后才会被保存为续接点）；只启动不发消息不会在 agy 里留下会话。续接的会话在 `session/resume` 成功后立即公布 |
| 正文 | `session/update` 的 `agent_message_chunk` 是增量片段，逐段写入卡片；遇到工具、思考或本轮结束时定稿该段。思考（`agent_thought_chunk`）只更新思考进度，不写正文 |
| 工具 | 每个工具都是 `tool_call`（`name` + `rawInput`）再 `tool_call_update`：出现即显示，completed/failed 时写入输出（`rawOutput` 可能是 `{output}` 或纯字符串，缺失时取 `content` 文字）。名字像 shell 且带命令参数的工具（`run_command` + `CommandLine`）按 shell 命令渲染，首行 `# desc:` 作为标题；`read_file`/`write_file`/`edit_file`（`Path`，edit 的 `Target`/`Replacement` 对应「查找 / 替换为」）显示路径；`search_web` 显示为网页搜索；`schedule`、`manage_task`、`manage_subagents`、`send_message`、`define_subagent`、`run_workflow`、`enter_plan_mode` 映射到各自的中文展示（定时任务、后台任务、子 Agent 管理、发消息给 Agent、定义子 Agent、工作流、交回规划），`exit_plan_mode` 与 Claude 的 ExitPlanMode 一样显示计划；带 `ArtifactMetadata` 的写文件是给用户看的产物（实施计划、走查等，存在 agy 的 brain 目录里），按 Markdown 展开并注明是否等你确认；其他工具原名原参显示。规则集中在 `AGY_TOOL_RULES`、`AGY_NAMED_TOOLS` 与 `normalizeAgyTool`。实测 `search_web`、`manage_task`、`manage_subagents`、`invoke_subagent` 的完成更新不带任何输出（结果只给模型），卡片只能显示调用本身 |
| 步骤清单 | agy（1.5.16 起）用 `update_steps` 工具跟踪多步任务：每次调用带完整清单 `{steps: [{title, status}]}`（最多 12 项，替换上一份；状态 pending、in_progress、done、skipped、failed），ACP 不另发标准的 `plan` 更新。完成的调用转成计划更新（与 Codex `update_plan`、DSH todo 同一条路）：卡片底部的「📋 当前计划」实时清单换成最新一份，过程记录另留一份快照，跳过与失败各有图标与计数；调用本身不显示为工具。agy 拒绝的调用（参数无效等）显示为一条失败的工具。ACP 标准的 `plan` 更新同样转成计划面板 |
| 后台命令 | `run_command` 等待 WaitMsBeforeAsync（500–10000 ms）后仍未结束就转入后台，ACP 不为此另发事件，工具一直是 in_progress 直到命令结束。Lodestar 在等待时间之后再过 1.5 秒仍未结束即视为已转入后台：工具行以「已转入后台运行」收尾，任务卡新增一行后台进程（⏳），`hi`、`bl` 与单聊面板的后台进程数取这些命令（`backgroundProcessCount`）；命令结束时（本轮、之后的回合或回合之外）按退出结果结算该行并附输出：退出码非零为失败，失败且没有输出（`manage_task` 终止、打断）为已停止。非常驻的后台命令让本轮开到它结束；常驻（`IsDaemon`）的不挡本轮，本轮结束时仍在运行的命令照样转成后台进程，而不是标为「未完成」。进程因打断超时被换掉时，它的后台命令一并按已停止结算 |
| 定时任务 | `schedule`（一次性 `DurationSeconds` 或 cron `CronExpression`，`Prompt` 为到时提醒内容）立即返回，工具在 ACP 里保持 in_progress 直到触发。登记 1.5 秒后仍在运行即以「已登记：…」收尾（当场失败的仍显示失败）；非常驻的定时器让本轮开到它触发为止 |
| 回合外唤醒 | 常驻命令结束、常驻 cron 触发或回合外启动的子 Agent 回报时，agy 在没有 prompt 的情况下自行唤醒，输出照常经 `session/update` 推来，没有结束信号（实测）。第一条看得见的输出（正文、新工具、计划；单独的思考不算，迟到的旧工具更新也不算）开一轮：先发 `scheduled_turn_input`，Session 开唤醒卡——刚有后台命令结束时为 `🔁 后台任务完成…`（说明写哪条命令），仍有登记中的定时任务时为 `⏰ 定时任务触发…`（说明写提醒内容）——卡片落地前到达的正文、工具与计划按顺序缓存、落地后回放。约 8 秒没有新输出、也没有在等的提问与前台工具即结束这一轮，用量为 `MISS`（ACP 不报）。唤醒期间用户发的消息并入这次唤醒：立即作为 prompt 发给 agy，卡片换到「📥 追加」，这一轮以该 prompt 返回为结束（实测 agy 先写完这次唤醒再处理新 prompt；若先结束唤醒、消息另起一轮，唤醒剩下的输出会与这一轮抢卡）；`stop` 发 `session/cancel`，短暂静默即按打断结算，10 秒内仍在输出、或刚打断后又继续输出就停掉进程，下一条消息续接会话 |
| 子 Agent | `invoke_subagent`、`browser_subagent` 只是启动子 Agent（工具约 1 秒内完成），显示在任务卡的子 Agent 行（🤖）。ACP 不推子 Agent 的过程与结果，也不报它何时结束；有 prompt 的回合开到非守护的后台工作（含子 Agent）结束为止，所以这类回合结束时结算全部还没结算的子 Agent（打断为已停止）。回合外唤醒里启动的：之后一次没有别的已知来由的唤醒结束时按推断结算（子 Agent 结束会唤醒主 Agent，摘要写明是推断），否则留到下一个有 prompt 的回合结束 |
| 交互提问 | agy 的 `ask_question` 经 `elicitation/create` 表单发来，显示为与 Claude 相同的提问卡；回答的选项转回原生取值，自由文字写进对应的「其他」字段；拒绝回 decline，`stop`/`kill` 时未答的提问回 cancel 并收起面板；表单装不下的回答（对不上任何选项、又没有自由回答字段）不截掉一部分，而是拒绝该提问并提示原因。独立服务调用不能等人回答，不声明提问能力 |
| 用量 | 每个 `session/prompt` 的响应带这次请求的用量；一轮的用量是该轮各请求之和（含追加），缺任一个时显示 `MISS` 而不是 0；某一项只要有一个请求没报，这一项就显示 `MISS`，不做部分求和。input 不含缓存命中，「入 / 缓 / 出」直接取 input、cache read（及 cache write）、output |
| 上下文 | `usage_update` 报告最近一次模型调用的上下文大小与容量，footer 的 🧠 按占用除以容量直接计算（与 Claude 相同，不扣 Codex 的固定基线）；`/compact` 之后的读数是压缩这次调用的，清空后等下一轮 |
| 额度 | 不经 ACP：来源以只读的 `agy -p /usage --output-format json` 读取按模型组的 5h/周窗口，`agy -p /credits` 读取 G1 积分，见[账号与模型](models.md#antigravity-cli) |
| 追加消息 | 回合中发来的消息作为另一个 `session/prompt` 立即送入（steer）。实测较早的请求随即返回，剩下的工作与回复归最新的请求：较早请求返回即确认追加已被接收，Session 按此切换到新卡、顶部列出追加内容；最后一个请求返回才结束本轮。请求的返回在读到该行时就同步处理，保证追加确认先于属于新请求的输出，新回复不会落在旧卡上。agy 当场拒绝的追加只提示一次「追加消息未送达，未自动重发」，不重发 |
| 打断 | `stop` 发 `session/cancel`：本轮以 cancelled 结束，进行中的工具标为失败，进程不退出，下一条消息直接在同一进程继续。输入还排在宿主一侧（进程启动、续接或压缩中）时 `stop` 丢弃它并按打断结算。10 秒内本轮仍没结束才停掉进程（关 stdin→SIGTERM→SIGKILL），下一条消息新起进程以 `session/resume` 续接同一会话 |
| 换模型 | `session/set_model` 不用换进程：空闲时立即下发，执行中则在下一轮开始前下发，正在运行的这一轮保持原模型；下发失败如实报错并保留原模型 |
| 失败 | 其他退出报告为异常退出，附 stderr 末尾几行；识别到 `authentication required` 时提示在本机运行一次 agy 登录或配置 API Key 模式，识别到地区不受支持时提示更换出口。stderr 只在内存中保留最后几行用于提示，不写日志 |
| 宿主约定 | 飞书通道约定（委派时为 worker 约定）经 ACP 的 `_meta.antigravity.systemPrompt.append` 追加到系统提示，新建与每次续接（含 `rs` 就地续接、委派续跑）都带上，不占用第一条输入（agy 以第一条消息作会话标题，标题保持为用户的话） |
| 历史会话（`rs`） | 进程已停时经官方 ACP 服务列出：启动 `agy acp`（换行分隔 JSON-RPC 2.0，命令、清洗后的环境与会话进程相同，工作目录为会话目录），`initialize` 后逐页 `session/list`（跟随 `nextCursor`），20 秒总时限，查完关闭 stdin 并结束进程（不退出则 SIGTERM，再 SIGKILL）。实测 agy 忽略 `cwd` 参数、返回本机全部会话，所以按目录过滤：两侧都取 realpath 后比较（macOS 报 `/private/var/...`），目录已不存在的尾段原样比较；agy 报出的目录是 URI 转义过的（WT 目录 `项目[分支]` 报成 `项目%5B分支%5D`，空格、中文同理），比较时也试解码后的路径；缺会话 ID、绝对 cwd 或可解析的 `updatedAt` 的行不展示，委派会话不列出。标题即第一条用户消息，以宿主约定块开头的（旧版 Lodestar 建的会话）显示为「（Lodestar 会话，开头为宿主约定）」。查询失败、超时、协议错误如实报错，不显示部分或编造的列表 |
| 续接所选会话 | agy 不能分叉，所选会话在本群就地续接：以 `session/resume` 恢复，进程恢复后立即把本群续接点改为它（否则 daemon 重启或进程存活时的 `rs` 会回到旧会话）。结果卡为「已续接」：`session/resume` 成功即为已接入。别的群保存的续接点、别的群存活的进程或另一个正在进行的续接已指向该会话时拒绝，本群绑定不变；本群自己原来的绑定可以续接 |
| 主动压缩（`cm`） | 在同一 ACP 会话里发送 `/compact`（ACP 通告的命令）：实测没有正文输出，以 end_turn 结束即算完成，没有「无需压缩」信号；其他结束原因或错误显示原生说明。还没收到过输入的新会话显示无需压缩。`stop`、`restart`、`clear`、`kill` 让压缩立即以取消结束：先发 `session/cancel`，10 秒内不结束就停掉进程，`kill` 直接停止并等它退出；进程退出之前不放行排队的输入。压缩后的上下文要等下一轮的读数，完成状态不显示 🧠 |

模型目录：每次刷新在 Lodestar 数据目录下执行 `agy models`（30 秒超时），解析「slug + 显示名」两列，跳过表头和空行。末段为档位（low、medium、high、xhigh、max）的 slug 合并为一个模型，档位按 low→max 排列，默认 high（没有 high 时取最高一档，配置的 `effort` 在模型支持时优先），显示名去掉末尾的档位括注；没有档位后缀的 slug 自成一个模型，档位只有「模型默认」。补录模型只有「模型默认」，原样作为 `session/set_model` 的模型 ID 传入。查询失败（未登录、超时、非零退出或输出无法识别）时目录显示 `MISS` 与原因，不猜测模型。

当前限制：agy 本身没有分叉或回退——无头模式以退出码 2 拒绝 `/fork`、`/branch`、`/rewind`、`/undo`（`not available in print mode`），ACP 的 `sessionCapabilities` 也只有 resume、close、load、list——所以 `fk`、`bk` 说明这一原因后不执行。回合外唤醒没有原生结束信号，按静默期结束，也没有用量；子 Agent 的过程、网页搜索结果与后台任务管理的返回内容 ACP 不提供。agy 的 plan 模式（规划模型写 `implementation_plan.md` 产物、等确认后交给执行模型，`enter_plan_mode`/`exit_plan_mode`）由会话模式决定，Lodestar 保持默认模式，不提供切换。受管 Skill 同步到 agy 读取的 `~/.gemini/config/skills`。协议细节已用 agy 1.5.20 实测核对（握手与 `_meta` 系统提示、文本增量、`run_command` 与 MCP 工具载荷、追加、`session/cancel`、`session/set_model`、图片、`usage_update`、`ask_question` 的 elicitation、`/compact`、`session/resume`、`invoke_subagent`、`update_steps`、后台命令与常驻命令、`schedule` 定时器与 cron、`manage_task`、`manage_subagents`、`search_web`、产物写入、回合外唤醒及其间的 `session/cancel` 与新 prompt，以及 `-p /usage`、`-p /credits`）；主 Agent 实际声明的工具为 read_file、write_file、edit_file、run_command、manage_task、schedule、search_web、ask_question、update_steps、invoke_subagent、define_subagent、manage_subagents、send_message、run_workflow（plan 模式另有 enter/exit_plan_mode）。新版行为变化时以实测为准调整解析。

## 共享事件和委派

各进程类将原生文本、工具、结果、用量、压缩和后台任务转换成 `AgentProcess` 事件。共享事件由 Session 和卡片消费，保留各后端在初始化、上下文和后台任务上的差异。

主 Agent、委派 Agent 和原生子 Agent 均可继续派工，不设置 Lodestar 委派层数上限，也不禁用各后端原生委派工具。Lodestar Agent 不支持调用 Claude 订阅，遵守 Claude 用户协议；中转站等第三方来源的 Claude 模型仍可调用。限制仅按来源 ID 与类型判断，不按模型名称或显示名判断，主会话的 Claude 订阅能力不受影响。Skill、worker 提示词和运行时入口保持一致；项目调用的非交互要求及调用方负责交付的规则沿委派链继承。Lodestar 后续任务记录当前调用方作为父任务，续跑来源单独记录，取消沿父子关系传播。运行状态原子落盘，大段输入输出单独存放；委派会话登记后从主会话的历史列表中排除。

委派、原生子 Agent 和后台任务由同一个 `AgentCards` 实例展示。每项仅显示状态和一句说明，类型、进度、任务正文、结果、待回答问题及失败原因放在折叠体内，动作只展示最近三步。原生子 Agent 启动即展示，普通前台命令仍在观察池中；启动工具和 SDK task id 关联后只保留一项。

按对话 ID 定位消息尾部的委派卡，复用至容量用满或出现新消息。发新主卡和中途换卡时，先把旧卡上的未完成任务行清走（已完成行留作历史），新卡落地后再在末尾重建一张委派卡；之后的任务进度只写这张新卡。Card Kit 生命周期由共享卡片统一结算，停止主进程只结算其所属任务，不关闭仍有委派执行的共享卡；不展示 depth、session id 或 request id。

## 源码与验证

- 启动与协议：`src/agent-launch.ts`、`src/agent-process.ts`、`src/codex-process.ts`、`src/claude-agent-process.ts`、`src/dsh-process.ts`、`src/dsh-runtime.ts`、`src/dsh-bridge.ts`、`src/agy-process.ts`、`src/agy.ts`。
- 路由与配置：`src/token-source*.ts`、`src/session-model.ts`、`src/config.ts`、`src/claude-models.ts`。
- 会话分支：`src/conversation.ts`、`src/session-temp.ts`、`src/temp-session-runtime.ts`、`src/feishu.ts`。
- 委派：`src/agent-service.ts`、`src/agent-runner.ts`、`src/agent-session-registry.ts`。

本地检查使用 `bun run typecheck`、`bun test` 和 `bun run build`。真实后端与飞书交互使用以下探针，运行前阅读[脚本说明](../scripts/AGENTS.md)，明确账号、目标群和允许的副作用。

| 脚本 | 验证内容与运行条件 |
| --- | --- |
| [test-openrouter.ts](../scripts/test-openrouter.ts) | 真实 API/SDK 工具调用、model/effort 参数与原生 resume；显式提供私有凭据、输出目录和 `--agent-runtimes`，不连接飞书 |
| [test-dsh-glm.ts](../scripts/test-dsh-glm.ts) | 使用已配置的 GLM Coding Plan 验证 DSH 工具调用与原生 resume，只操作私有临时目录，不连接飞书 |
| [test-model-panel-live.ts](../scripts/test-model-panel-live.ts) | 在指定群和已有 daemon 上验证模型面板回调、显示/隐藏、补录/删除及回复；发送测试消息并临时修改模型设置，结束后恢复 |

模型面板探针覆盖服务端回调与真实飞书消息更新；客户端点击手势需另外验证。校验卡片时读取 `raw_card_content`，并等待同一回复卡的最终 footer；布局或协议变更后需在加载新代码的 daemon 上重新验证。
