/**
 * Read config.toml — minimal hand-rolled parser sufficient for the
 * scalar-value-only schema we expect:
 *
 *   [feishu]
 *   app_id = "cli_..."
 *   app_secret = "..."
 *
 *   [runtime]
 *   projects_root = "~/"      # optional, defaults to $HOME
 *   live_elapsed = "bucket"   # optional: "bucket"(default) | "second"
 *
 *   [runtime.agent_auto_update] # opt in per Agent; never checks at boot
 *   codex = false
 *   claude = false
 *   dsh = false
 *
 *   [notify]                  # all optional
 *   bind = "127.0.0.1"        # default 127.0.0.1 (loopback only)
 *   port = 9876               # default 9876
 *
 *   [imagegen]                # optional independent Images API channel
 *   api_key = "sk-..."
 *   base_url = "https://..."  # optional OpenAI-compatible proxy
 *   model = "gpt-image-2.6-flare"  # optional default CLI model
 *   enabled = "true"          # optional; default true iff api_key set
 *
 * Loaded synchronously at import time; downstream modules read the
 * exported `config` object directly.
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { CONFIG_FILE } from './paths'
import { parseWatchdogMode, parseWatchdogSettings, type WatchdogMode } from './turn-watchdog'
import { ConfigError } from './config-error'
// 纯类型/纯解析从 ./config-parse 引入并对外再导出(保持 './config' 公开 API 不变)。
// 拆分是为了让解析逻辑的单测可从 './config-parse' 导入,不受 mock.module('./config') 污染。
import { parseClaudeModelProfile, stripTomlComment, type ClaudeModelConfig } from './config-parse'
export { parseClaudeModelProfile, type ClaudeModelConfig }
import { normalizeDomain } from './feishu-endpoint'

/** 活跃 footer / 后台卡 header 耗时展示模式(config `[runtime].live_elapsed`)。 */
export type LiveElapsedMode = 'bucket' | 'second'

export interface BiliConfig {
  /** Master switch for routing backend Agent sessions through local billion-context proxy (default true). */
  enabled: boolean
  /** Loopback HTTP(S) origin of the local bili proxy (default "http://127.0.0.1:8787"). */
  origin: string
  /** Switch for routing Codex sessions through bili (default true). */
  codex: boolean
  /** Opt-in switch for routing Antigravity CLI (`agy`) through bili (default false:
   *  bili's Google wire-mode streaming / fold-reconcile can drop `thoughtSignature`
   *  on parallel `functionCall` parts and trigger 400 INVALID_ARGUMENT). */
  agy: boolean
  /** Auto-compact Codex sessions routed through bili once active rollout history
   *  since the last compaction reaches this size in MiB (default 256; 0 disables).
   *  Prevents Codex full-history resends (e.g. accumulated inline base64 images)
   *  from crossing V8's ~512 MiB string ceiling inside bili. */
  codexCompactMib: number
}

export interface LodestarConfig {
  feishu: {
    app_id: string
    app_secret: string
    /** 开放平台区域：缺省 feishu（open.feishu.cn）；lark 使用 open.larksuite.com；
     *  私有化可写 https 源站。见 feishu-endpoint.ts。 */
    domain?: string
  }
  runtime: {
    projects_root: string
    /** Opt-in periodic Agent updates. Startup never checks or installs versions. */
    agent_auto_update: Record<'codex' | 'claude' | 'dsh', boolean>
    /**
     * 活跃 footer / 后台卡 header 的耗时展示。
     * - `bucket`(默认):粗档位,只在档位边界 push,省飞书配额
     * - `second`:按时长选择单位,每秒刷新；长时间运行后降低刷新频率
     */
    live_elapsed: LiveElapsedMode
  }
  notify: {
    bind: string
    port: number
  }
  watchdog: {
    codexMode: WatchdogMode
    stallMs: number
    repeatNoopLimit: number
    silentWarnMs: number
    interruptGraceMs: number
  }
  /** Env vars injected into the spawned `codex app-server` subprocess.
   * Empty record = no injection; Codex uses the user's ChatGPT login. */
  codex: {
    env: Record<string, string>
    /** Per-slot 第三方 provider 档位,对应 `[codex.models.<slug>]`。空 record =
     * 只有内建 gpt-5.6-sol 登录/默认档。见 src/codex-models.ts。 */
    models: Record<string, CodexModelConfig>
  }
  /** Env vars injected into the Claude Code subprocess used by
   * `@anthropic-ai/claude-agent-sdk`. Empty record = inherit the user's
   * local Claude Code configuration. */
  claude: {
    /** 显式指定 SDK spawn 的 Claude Code 可执行文件或参数透传包装器。
     * 未设置时使用 SDK 默认入口。 */
    bin?: string
    /** 新 session(无持久化 model 选择)的默认档位,取 [claude.models.*] /
     * 内建档位的 key(如 "glm")或固定项 model(如 "claude:glm" / "gpt-5.6-sol")。
     * 未设置 = 硬编码登录默认 Fable 5。只订阅 GLM 的用户设 "glm" 后,新群首条
     * 消息直接走 GLM,不必先手动切一次。 */
    defaultModel?: string
    /** 全局默认 setting_sources,兜底所有未在 [projects.<name>] 里显式配置
     * setting_sources 的项目。语法与项目级完全一致("auto" / 逗号列表),
     * 项目级优先。未设置 = 硬编码 "user"。设 "auto" 后新建项目(新群)自动
     * 按目录探测加载 .claude//CLAUDE.md —— 注意 auto 会整体加载项目 hooks,
     * 见 README「auto 档要点」。解析在 settingSourcesFromProfile。 */
    defaultSettingSources?: string
    env: Record<string, string>
    models: Record<string, ClaudeModelConfig>
  }
  /** Per-project launch profiles keyed by session name (= group name).
   * Empty record ⇒ every project runs with Lodestar defaults. */
  projects: Record<string, ProjectProfile>
  /**
   * Independent image-generation channel for the bundled `imagegen` skill
   * (CLI → OpenAI Images API). Orthogonal to chat `[codex.models.*]` /
   * `[claude.models.*]` — main task model stays unchanged; agents call the
   * skill/wrapper when they need a bitmap. See `src/imagegen-skill.ts`.
   */
  imagegen: ImagegenConfig
  /** `[deepseek-harness]` —— DSH 原生后端(provider 'dsh')自己的账号段。
   *  与 `[claude.models.deepseek]`(双轨过渡 D-08 的 Claude 兼容 deepseek 档)
   *  是两条互不相读的路径:本段只被 provider === 'dsh' 的代码读取
   *  (src/token-source-dsh.ts),claude 兼容档的读路径(src/claude-models.ts)
   *  不读本段;反之 dsh 也不读 `[claude.models.*]`。缺段为 undefined,
   *  不写任何默认凭据。 */
  deepseek_harness?: DeepseekHarnessConfig
  /** [token_source.<id>] 账号配置；群内启用和补录会更新对应节。 */
  token_sources: Record<string, TokenSourceConfig>
  /** Optional `[agent]` table: Lodestar Agent admission limits (code defaults apply when absent). */
  agent?: AgentAdmissionConfig
  /** Optional `[bili]` table: local billion-context proxy routing (default enabled on 127.0.0.1:8787). */
  bili: BiliConfig
  /** 通用中转站端点；每个条目由 API Key、地址和协议类型定义。 */
  relays: Record<string, RelayConfig>
}

/** `[deepseek-harness]` 账号段(ND-03 本地定形,全标量,parseToml 语义内)。 */
export interface AgentAdmissionConfig {
  /** Concurrent Claude subscription Agent runs across all accounts (default 4). */
  claude_sub_max_concurrent?: number
  /** Concurrent Claude subscription Agent runs per account (default 2). */
  claude_sub_max_per_account?: number
}

export interface DeepseekHarnessConfig {
  /** 飞书展示名;缺省 'DeepSeek Harness'。 */
  display?: string
  /** 唯一启用凭据:缺失即 enabled() 为假,spawn 前置门拒绝。 */
  api_key?: string
  /** DSH 官方端点;缺省 https://api.deepseek.com。 */
  base_url?: string
  /** DSH 原生模型名(如 deepseek-v4-pro,不带 [1m] 后缀语义)。 */
  model?: string
  /** DSH 档位词表 off/low/high/max 之一;缺省由目录默认档兜底。 */
  effort?: string
  /** 逃生阀:DSH 子进程用的 node 可执行文件 → LODESTAR_DSH_NODE。 */
  bin?: string
}

/** `[imagegen]` — optional independent Images API channel. */
export interface ImagegenConfig {
  /** Master switch. Default true when `api_key` is set, else false. */
  enabled: boolean
  /** OpenAI-compatible Images API base, e.g. `https://api.wuhen-ai.com`. */
  baseUrl?: string
  /** Bearer key for the Images API (injected only into the lodestar-imagegen wrapper). */
  apiKey?: string
  /** Default `--model` for the CLI (e.g. `gpt-image-2.6-flare`). */
  model: string
}

/** 第三方 Codex provider(OpenAI 兼容端点)接入配置,对应 `[codex.models.<slug>]`。
 * 配了 base_url 即视为 API 路由:spawn 时用 `codex app-server -c` 覆盖注入一个
 * `lodestar_<slug>` provider,并把 api_key 注入 env。都不配 = 登录档,继承用户
 * 全局 `~/.codex/config.toml`。见 src/codex-models.ts。 */
export interface CodexModelConfig {
  display_name?: string
  description?: string
  model?: string
  base_url?: string
  /** `chat` | `responses`;缺省 `chat`。第三方 OpenAI 兼容端点多用 chat。 */
  wire_api?: string
  api_key?: string
  /** 覆盖装 key 的环境变量名(缺省 lodestar 生成 LODESTAR_CODEX_<SLUG>_KEY)。 */
  env_key?: string
  /** 走 codex 的 OpenAI auth(如无痕 wuhen);置 "true" 时可不配 api_key。 */
  requires_openai_auth?: string
  /** 显式声明路由;缺省由是否配了 base_url 推断。 */
  route?: 'login' | 'api'
  /** 该档位锁定的思考强度(none|minimal|low|medium|high|xhigh);缺省回落 xhigh。 */
  effort?: string
}

/** Token source 配置(一个账号)。parseToml 只支持标量,故 models/slots 用复合字符串。
 *  agent       — 'codex' | 'claude' | 'dsh' | 'agy'(协议强制)
 *  auth        — 'chatgpt-login'(codex 订阅)
 *  base_url + auth_token / api_key — claude 第三方(GLM/DeepSeek/中转)
 *  bin         — Claude 包装器、DeepSeek Harness 使用的 Node 可执行文件，或 Antigravity CLI 的 agy 命令
 *  model       — 默认模型 slug(codex 下发 gpt-5.6-sol;claude 真实模型走 slots)
 *  effort      — 默认 effort
 *  models      — OpenRouter/中转站的显式可选列表；GLM/DeepSeek 经验证的补录模型
 *  hidden_models — 非 OpenRouter 来源从接口目录中隐藏的模型(逗号分隔)
 *  shown_models — 自动精选列表之外显式显示的接口模型(逗号分隔)
 *  custom_models — 所有来源的列表外补录记录(逗号分隔，不代表已验证可运行)
 *  slots       — claude 槽位映射 'opus=X,sonnet=Y,haiku=Z'
 *  usage       — 额度查询策略 'codex-rate-limit' | 'glm-coding-plan' | 'none' */
export interface TokenSourceConfig {
  agent?: string
  /** Claude Code 订阅的 Lodestar 开关；省略时保持自动识别本机登录。 */
  enabled?: boolean
  display?: string
  auth?: string
  base_url?: string
  auth_token?: string
  api_key?: string
  bin?: string
  /** reclaude 组织 ID；省略时跟随 reclaude 的当前组织。 */
  org?: string
  model?: string
  effort?: string
  models?: string
  hidden_models?: string
  shown_models?: string
  custom_models?: string
  slots?: string
  usage?: string
  default?: boolean
}

/** 通用中转站端点配置。
 * `anthropic` 为 Claude Code Messages 端点；`openai` 同时提供 Codex
 * Responses 和 DeepSeek Harness 的 OpenAI Completions 视图。 */
export interface RelayConfig {
  display?: string
  enabled?: boolean
  api_key?: string
  base_url?: string
  protocol?: string
  balance_script?: string
  models?: string
  shown_models?: string
  hidden_models?: string
  custom_models?: string
}

/** [projects.<name>] 主会话启动配置。cwd 用于两个后端，其余字段用于 Claude。
 * Token Source 指定的 settingSources 优先于项目配置。 */
export interface ProjectProfile {
  /** Absolute working directory. Falls back to `PROJECTS_ROOT/<name>`. */
  cwd?: string
  /** Comma-separated setting sources, e.g. `"project"` or `"user,project"`.
   * Special value `"auto"`: auto-detect `<cwd>/.claude` or `<cwd>/CLAUDE.md` →
   * `['user','project','local']` if present, else `['user']`.
   * See `settingSourcesFromProfile` in claude-agent-process.ts. */
  settingSources?: string
  /** Only use MCP servers loaded via `loadProjectMcp`; ignore user/global MCP. */
  strictMcp?: boolean
  /** Comma-separated built-in tool allow-list, e.g. `"Read,Write,Edit,Bash,Glob,Grep"`. */
  tools?: string
  /** Read `<cwd>/.mcp.json` and pass its servers to the SDK. Default true
   * (parity with bare `claude`, which discovers project .mcp.json). */
  loadProjectMcp?: boolean
  /** Optional Codex watchdog mode override for this project. */
  watchdogMode?: WatchdogMode
}

function expandTilde(v: string): string {
  return v.replace(/^~(?=\/|$)/, homedir())
}

/** Agent protocols require absolute workspace roots. Resolve relative config
 * values against the daemon's cwd, preserving their existing runtime target. */
function resolveProjectPath(v: string): string {
  return resolve(expandTilde(v))
}

/** /notify is an unauthenticated loopback API; reject any non-loopback bind. A `*.localhost`
 * name is not accepted: the Agent API URL and Host check only trust addresses and `localhost`. */
function isLoopbackBind(bind: string): boolean {
  const host = bind.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host === '::1') return true
  return /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host)
}

/** A table header's name as parseToml keys it (inner text, trimmed), or null for any other line.
 * Quoted key parts may contain `]`, as in a worktree project `[projects."repo[wt]"]`. */
export function tomlTableName(raw: string): string | null {
  const line = stripTomlComment(raw).trim()
  const header = line.match(/^\[([^\]]+)\]$/) ?? line.match(/^\[((?:[^\]"']|"(?:[^"\\]|\\.)*"|'[^']*')+)\]$/)
  return header ? header[1].trim() : null
}

/** Basic-string body that parseToml reads back unchanged: only `\` and `"` are escaped (a tab
 * stays raw). The reader is line based, so a value with a line break cannot be stored. */
export function tomlEscape(value: string, key = '配置值'): string {
  if (/[\r\n]/.test(value)) throw new Error(`${key} 不能包含换行符`)
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function parseToml(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = { _: {} }
  let section = '_'
  for (const raw of text.split('\n')) {
    // 引号感知剥注释(上游 ec149d7):字符串值内的 # 是数据,不是注释。
    const line = stripTomlComment(raw).trim()
    if (!line) continue
    const name = tomlTableName(line)
    if (name !== null) {
      section = name
      out[section] ??= {}
      continue
    }
    const kv = line.match(/^([\w.-]+)\s*=\s*(.+)$/)
    if (kv) {
      let v = kv[2].trim()
      const dq = v.startsWith('"') && v.endsWith('"')
      const sq = v.startsWith("'") && v.endsWith("'")
      if (dq || sq) {
        v = v.slice(1, -1)
        // TOML basic strings (double-quoted) get \\, \" unescaped;
        // single-quoted literal strings stay raw per TOML spec.
        // Mirror escapeTomlString() in src/setup.ts and tomlEscape() above.
        if (dq) v = v.replace(/\\([\\"])/g, '$1')
      }
      out[section][kv[1]] = v
    }
  }
  return out
}

// stripTomlComment 从 ./config-parse 导入(见文件头 import;放独立模块便于
// 单测解析逻辑,不受 mock.module('./config') 污染)。

export function loadConfig(): LodestarConfig {
  let raw: string
  try {
    raw = readFileSync(CONFIG_FILE, 'utf8')
  } catch (e) {
    process.stderr.write(
      'lodestar: cannot read configuration\n' +
      `  → 运行 \`lodestar setup\` 走交互式向导生成 (Feishu / Codex / 工作目录)\n` +
      `  → 或手写: 设 LODESTAR_CONFIG=/path/to/config.toml 覆盖默认路径\n` +
      `    [feishu]\n    app_id = "cli_xxx"\n    app_secret = "xxx"\n\n`,
    )
    throw e
  }
  const t = parseToml(raw)
  const appId = t.feishu?.app_id
  const appSecret = t.feishu?.app_secret
  if (!appId || !appSecret) {
    throw new ConfigError('lodestar: configuration is missing [feishu].app_id / [feishu].app_secret')
  }
  let feishuDomain: string | undefined
  try { feishuDomain = normalizeDomain(t.feishu?.domain) }
  catch (error) {
    // The rejected value can be a URL with credentials; name the key and accepted forms only.
    throw new ConfigError(
      'lodestar: [feishu].domain must be "feishu", "lark" or an https origin such as "https://open.feishu.cn"',
      { cause: error },
    )
  }
  const projectsRoot = resolveProjectPath(t.runtime?.projects_root ?? homedir())
  // [runtime.agent_auto_update] 三开关(上游 659dddb / D-06):默认全 false —— 不给
  // 任何 agent 注册定时器即为"启动时不检查不更新"。旧标量形态按原值迁移,但节与标量
  // 互斥、未知 agent 名与非法布尔值都明确报错,不静默忽略(T-02-20)。
  const agentAutoUpdate: LodestarConfig['runtime']['agent_auto_update'] = { codex: false, claude: false, dsh: false }
  const agentAutoUpdateSection = t['runtime.agent_auto_update']
  const legacyAgentAutoUpdate = t.runtime?.agent_auto_update
  if (legacyAgentAutoUpdate !== undefined) {
    if (agentAutoUpdateSection) {
      throw new ConfigError('lodestar: legacy [runtime].agent_auto_update cannot be combined with [runtime.agent_auto_update]')
    }
    if (legacyAgentAutoUpdate !== 'true' && legacyAgentAutoUpdate !== 'false') {
      throw new ConfigError(`lodestar: [runtime].agent_auto_update must be true or false, got "${legacyAgentAutoUpdate}"`)
    }
    // Migrate the previous boolean without changing an explicit update choice.
    for (const agent of ['codex', 'claude', 'dsh'] as const) agentAutoUpdate[agent] = legacyAgentAutoUpdate === 'true'
    process.stderr.write('lodestar: 旧 agent_auto_update 总开关已按原值映射为三个开关;请改用 [runtime.agent_auto_update] 的 codex、claude、dsh 配置。\n')
  } else if (agentAutoUpdateSection) {
    for (const [agent, value] of Object.entries(agentAutoUpdateSection)) {
      if (agent !== 'codex' && agent !== 'claude' && agent !== 'dsh') {
        throw new ConfigError(`lodestar: unknown [runtime.agent_auto_update] Agent "${agent}"`)
      }
      if (value !== 'true' && value !== 'false') {
        throw new ConfigError(`lodestar: [runtime.agent_auto_update].${agent} must be true or false, got "${value}"`)
      }
      agentAutoUpdate[agent] = value === 'true'
    }
  }
  const liveElapsedRaw = (t.runtime?.live_elapsed ?? 'bucket').trim().toLowerCase()
  if (liveElapsedRaw !== 'bucket' && liveElapsedRaw !== 'second') {
    throw new ConfigError(
      `lodestar: [runtime].live_elapsed must be "bucket" or "second", got "${t.runtime?.live_elapsed}"`,
    )
  }
  const liveElapsed: LiveElapsedMode = liveElapsedRaw
  // Accept the bracketed IPv6 spelling but listen with the bare address.
  const notifyBind = (t.notify?.bind ?? '127.0.0.1').trim().replace(/^\[([^\]]+)\]$/, '$1')
  if (!notifyBind) {
    // An empty host makes the HTTP server listen on every interface.
    throw new ConfigError('lodestar: [notify].bind must not be empty; use "127.0.0.1"')
  }
  if (!isLoopbackBind(notifyBind)) {
    // /notify has no authentication; listening beyond loopback would expose
    // project routing, cards and results to the local network.
    throw new ConfigError(`lodestar: [notify].bind must be a loopback address (127.0.0.1, ::1 or localhost); remote access is not supported, got "${notifyBind}"`)
  }
  const notifyPortRaw = t.notify?.port ?? '9876'
  // parseInt 会静默吞掉 "9876abc" 的尾巴——先整型校验再解析(上游 ec149d7 同 hunk)。
  if (!/^\d+$/.test(notifyPortRaw.trim())) {
    throw new ConfigError(`lodestar: [notify].port must be an integer, got "${notifyPortRaw}"`)
  }
  const notifyPort = Number.parseInt(notifyPortRaw, 10)
  if (!Number.isFinite(notifyPort) || notifyPort <= 0 || notifyPort > 65535) {
    throw new ConfigError(`lodestar: [notify].port must be 1..65535, got "${notifyPortRaw}"`)
  }
  const configWatchdog = parseWatchdogSettings(t.watchdog)
  const envSection = (name: string): Record<string, string> => {
    const section = t[name] ?? {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(section)) {
      if (typeof v === 'string' && v.length > 0) out[k] = v
    }
    return out
  }
  const claudeModelSections = (): Record<string, ClaudeModelConfig> => {
    const out: Record<string, ClaudeModelConfig> = {}
    for (const [sectionName, section] of Object.entries(t)) {
      const prefix = 'claude.models.'
      if (!sectionName.startsWith(prefix)) continue
      const key = sectionName.slice(prefix.length).trim()
      if (!key) continue
      out[key] = parseClaudeModelProfile(section)
    }
    return out
  }
  const codexModelSections = (): Record<string, CodexModelConfig> => {
    const out: Record<string, CodexModelConfig> = {}
    const prefix = 'codex.models.'
    for (const [sectionName, section] of Object.entries(t)) {
      if (!sectionName.startsWith(prefix)) continue
      const key = sectionName.slice(prefix.length).trim()
      if (!key) continue
      const profile: CodexModelConfig = {}
      for (const [rawKey, value] of Object.entries(section)) {
        if (typeof value !== 'string' || value.length === 0) continue
        const field = rawKey.trim()
        if (
          field === 'display_name' ||
          field === 'description' ||
          field === 'model' ||
          field === 'base_url' ||
          field === 'wire_api' ||
          field === 'api_key' ||
          field === 'env_key' ||
          field === 'requires_openai_auth' ||
          field === 'route' ||
          field === 'effort'
        ) {
          ;(profile as Record<string, string>)[field] = value
        }
      }
      out[key] = profile
    }
    return out
  }
  const projectSections = (): Record<string, ProjectProfile> => {
    const out: Record<string, ProjectProfile> = {}
    const prefix = 'projects.'
    for (const [sectionName, section] of Object.entries(t)) {
      if (!sectionName.startsWith(prefix)) continue
      const name = sectionName.slice(prefix.length).trim()
      if (!name) continue
      const profile: ProjectProfile = {}
      for (const [rawKey, value] of Object.entries(section)) {
        if (typeof value !== 'string') continue
        const field = rawKey.trim()
        if (value.length === 0 && field !== 'watchdog_mode') continue
        switch (field) {
          case 'cwd':
            if (value.trim()) profile.cwd = resolveProjectPath(value)
            break
          // 原样存储;`"auto"` 与白名单校验在 settingSourcesFromProfile 处理
          case 'setting_sources': profile.settingSources = value; break
          case 'strict_mcp': profile.strictMcp = value === 'true'; break
          case 'tools': profile.tools = value; break
          case 'load_project_mcp': profile.loadProjectMcp = value === 'true'; break
          case 'watchdog_mode':
            profile.watchdogMode = parseWatchdogMode(
              value,
              `projects.${name}.watchdog_mode`,
              configWatchdog.mode,
            )
            break
        }
      }
      out[name] = profile
    }
    return out
  }
  // [deepseek-harness] 可选 —— DSH 原生后端自己的账号段(与 [claude.models.deepseek]
  // 互不相读,见 DeepseekHarnessConfig)。缺段返回 undefined;段内空标量忽略。
  const deepseekHarnessSection = (): DeepseekHarnessConfig | undefined => {
    const section = t['deepseek-harness']
    if (!section) return undefined
    const out: DeepseekHarnessConfig = {}
    for (const field of ['display', 'api_key', 'base_url', 'model', 'effort', 'bin'] as const) {
      const value = section[field]
      if (typeof value !== 'string' || !value.trim()) continue
      out[field] = field === 'bin' ? expandTilde(value.trim()) : value.trim()
    }
    return out
  }
  // [token_source.<id>] 节 —— 每节一个账号(凭据 + 模型 + 额度查询)。
  const tokenSourceSections = (): Record<string, TokenSourceConfig> => {
    const out: Record<string, TokenSourceConfig> = {}
    const prefix = 'token_source.'
    for (const [sectionName, section] of Object.entries(t)) {
      if (!sectionName.startsWith(prefix)) continue
      const id = sectionName.slice(prefix.length).trim()
      if (!id) continue
      const cfg: TokenSourceConfig = {}
      for (const [rawKey, value] of Object.entries(section)) {
        if (typeof value !== 'string') continue
        const field = rawKey.trim()
        if (field === 'enabled') {
          if (value !== 'true' && value !== 'false') throw new ConfigError(`[${sectionName}].enabled 必须为 true 或 false`)
          cfg.enabled = value === 'true'
        } else if (field === 'default') {
          cfg.default = value === 'true'
        } else if (
          field === 'agent' || field === 'display' || field === 'auth' ||
          field === 'base_url' || field === 'auth_token' || field === 'api_key' ||
          field === 'bin' || field === 'org' || field === 'model' || field === 'effort' ||
          field === 'models' || field === 'hidden_models' || field === 'shown_models' || field === 'custom_models' || field === 'slots' || field === 'usage'
        ) {
          ;(cfg as Record<string, string>)[field] = value
        }
      }
      out[id] = cfg
    }
    return out
  }
  const relaySections = (): Record<string, RelayConfig> => {
    const out: Record<string, RelayConfig> = {}
    const prefix = 'relay.'
    for (const [sectionName, section] of Object.entries(t)) {
      if (!sectionName.startsWith(prefix)) continue
      const id = sectionName.slice(prefix.length).trim()
      if (!id) continue
      const relay: RelayConfig = {}
      for (const [rawKey, value] of Object.entries(section)) {
        if (typeof value !== 'string') continue
        const field = rawKey.trim()
        if (field === 'enabled') {
          if (value !== 'true' && value !== 'false') throw new ConfigError(`[${sectionName}].enabled 必须为 true 或 false`)
          relay.enabled = value === 'true'
        } else if (field === 'display' || field === 'api_key' || field === 'base_url'
          || field === 'protocol' || field === 'balance_script' || field === 'models'
          || field === 'shown_models' || field === 'hidden_models' || field === 'custom_models') {
          ;(relay as Record<string, string>)[field] = value
        }
      }
      out[id] = relay
    }
    return out
  }
  // [codex.env] / [claude.env] 节可选 —— 空 record 就维持各 CLI 自己的登录态。
  const codexEnv = envSection('codex.env')
  const claudeEnv = envSection('claude.env')
  const claudeBin = t.claude?.bin ? expandTilde(t.claude.bin) : undefined
  const claudeDefaultModel = t.claude?.default_model?.trim() || undefined
  // 原样存储;"auto" 与白名单校验在 settingSourcesFromProfile 处理(与项目级同一套解析)
  const claudeDefaultSettingSources = t.claude?.default_setting_sources?.trim() || undefined
  // [imagegen] 可选 —— 独立 Images API 渠道(与聊天 model 档正交)。
  const imagegenSection = t.imagegen ?? {}
  const imagegenApiKey = typeof imagegenSection.api_key === 'string' ? imagegenSection.api_key.trim() : ''
  const imagegenBaseUrl = typeof imagegenSection.base_url === 'string' ? imagegenSection.base_url.trim() : ''
  const imagegenModelRaw = typeof imagegenSection.model === 'string' ? imagegenSection.model.trim() : ''
  const imagegenEnabledRaw = typeof imagegenSection.enabled === 'string' ? imagegenSection.enabled.trim() : ''
  // 显式 enabled=false 关闭;显式 true 开启;缺省 = 有 api_key 才开。
  const imagegenEnabled =
    imagegenEnabledRaw === 'false' || imagegenEnabledRaw === '0'
      ? false
      : imagegenEnabledRaw === 'true' || imagegenEnabledRaw === '1'
        ? true
        : imagegenApiKey.length > 0
  const imagegen: ImagegenConfig = {
    enabled: imagegenEnabled,
    baseUrl: imagegenBaseUrl || undefined,
    apiKey: imagegenApiKey || undefined,
    model: imagegenModelRaw || 'gpt-image-2.6-flare',
  }
  const agentAdmission: AgentAdmissionConfig = {}
  for (const [field, raw] of Object.entries(t.agent ?? {})) {
    if (field !== 'claude_sub_max_concurrent' && field !== 'claude_sub_max_per_account') continue
    const value = Number(raw.trim())
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`lodestar: [agent].${field} must be a positive integer`)
    agentAdmission[field] = value
  }
  const biliEnabledRaw = t.bili?.enabled?.trim()
  if (biliEnabledRaw !== undefined && biliEnabledRaw !== '' && biliEnabledRaw !== 'true' && biliEnabledRaw !== 'false') {
    throw new ConfigError(`lodestar: [bili].enabled must be true or false, got "${t.bili?.enabled}"`)
  }
  const biliEnabled = biliEnabledRaw === 'false' ? false : true
  const biliCodexRaw = t.bili?.codex?.trim()
  if (biliCodexRaw !== undefined && biliCodexRaw !== '' && biliCodexRaw !== 'true' && biliCodexRaw !== 'false') {
    throw new ConfigError(`lodestar: [bili].codex must be true or false, got "${t.bili?.codex}"`)
  }
  const biliCodex = biliCodexRaw === 'false' ? false : true
  const biliAgyRaw = t.bili?.agy?.trim()
  if (biliAgyRaw !== undefined && biliAgyRaw !== '' && biliAgyRaw !== 'true' && biliAgyRaw !== 'false') {
    throw new ConfigError(`lodestar: [bili].agy must be true or false, got "${t.bili?.agy}"`)
  }
  const biliAgy = biliAgyRaw === 'true'
  const biliCodexCompactMibRaw = t.bili?.codex_compact_mib?.trim()
  let biliCodexCompactMib = 256
  if (biliCodexCompactMibRaw !== undefined && biliCodexCompactMibRaw !== '') {
    if (!/^\d+$/.test(biliCodexCompactMibRaw)) {
      throw new ConfigError(
        `lodestar: [bili].codex_compact_mib must be an integer between 0 and 512, got "${t.bili?.codex_compact_mib}"`,
      )
    }
    const parsed = Number(biliCodexCompactMibRaw)
    if (!Number.isSafeInteger(parsed) || parsed > 512) {
      throw new ConfigError(
        `lodestar: [bili].codex_compact_mib must be an integer between 0 and 512, got "${t.bili?.codex_compact_mib}"`,
      )
    }
    biliCodexCompactMib = parsed
  }
  const biliOriginRaw = (t.bili?.origin ?? 'http://127.0.0.1:8787').trim()
  let biliOrigin: string
  try {
    const parsed = new URL(biliOriginRaw)
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username || parsed.password
      || (parsed.pathname !== '/' && parsed.pathname !== '')
      || parsed.search || parsed.hash
      || !isLoopbackBind(parsed.hostname)
    ) {
      throw new Error('invalid bili origin')
    }
    biliOrigin = parsed.origin
  } catch (error) {
    throw new ConfigError(
      'lodestar: [bili].origin must be a loopback http(s) origin such as "http://127.0.0.1:8787"',
      { cause: error },
    )
  }
  return {
    feishu: { app_id: appId, app_secret: appSecret, ...(feishuDomain ? { domain: feishuDomain } : {}) },
    runtime: { projects_root: projectsRoot, live_elapsed: liveElapsed, agent_auto_update: agentAutoUpdate },
    notify: { bind: notifyBind, port: notifyPort },
    watchdog: {
      codexMode: configWatchdog.mode,
      stallMs: configWatchdog.stallMs,
      repeatNoopLimit: configWatchdog.repeatNoopLimit,
      silentWarnMs: configWatchdog.silentWarnMs,
      interruptGraceMs: configWatchdog.interruptGraceMs,
    },
    codex: { env: codexEnv, models: codexModelSections() },
    claude: {
      bin: claudeBin,
      defaultModel: claudeDefaultModel,
      defaultSettingSources: claudeDefaultSettingSources,
      env: claudeEnv,
      models: claudeModelSections(),
    },
    projects: projectSections(),
    imagegen,
    deepseek_harness: deepseekHarnessSection(),
    token_sources: tokenSourceSections(),
    relays: relaySections(),
    bili: { enabled: biliEnabled, origin: biliOrigin, codex: biliCodex, agy: biliAgy, codexCompactMib: biliCodexCompactMib },
    ...(Object.keys(agentAdmission).length ? { agent: agentAdmission } : {}),
  }
}

export const config = loadConfig()

/** 账号配置写入后仅重载 token_sources，由调用方重建目录。 */
export function reloadTokenSources(): void {
  const next = loadConfig()
  config.token_sources = next.token_sources
  config.relays = next.relays
}
