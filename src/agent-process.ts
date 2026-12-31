import type { EventEmitter } from 'node:events'
import type {
  CanUseToolRequest,
  CodexModel,
  CodexReasoningEffort,
  CodexResultMeta,
  CodexUsage,
  ContextCompactedNotification,
  HookCallbackRequest,
  PlanDelta,
  ThreadGoal,
  TokenUsageUpdated,
  TurnPlanUpdated,
} from './codex-process'
// type-only:claude-agent-process 运行时也 import 本模块(CLAUDE_EFFORT 等),
// 双向仅类型引用,无运行时环。
import type {
  BgTaskStartedEvent,
  BgTaskProgressEvent,
  BgTaskUpdatedEvent,
  BgTaskSettledEvent,
} from './claude-agent-process'
// type-only:conversation.ts 亦仅类型引用本模块,无运行时环。
import type { ConversationCheckpoint } from './conversation'

/** 后端协议联合(上游 722e45a):codex / claude / dsh / agy。联合由本数组派生,
 *  新后端只在数组上加一项;`isAgentProvider` 是会话/面板判定 provider 的唯一守卫。 */
export const AGENT_PROVIDERS = ['codex', 'claude', 'dsh', 'agy'] as const
/** 主会话从发起初始化到就绪的总时限。打开历史的原生请求也要给足时间，避免提前打断长会话。 */
export const SESSION_INIT_TIMEOUT_MS = 10 * 60_000
export type AgentProvider = typeof AGENT_PROVIDERS[number]
export type AgentTurnTrigger = 'user_message' | 'bg_task_resume' | 'scheduled_wakeup' | 'watchdog_resume'
export function isAgentProvider(value: unknown): value is AgentProvider {
  return typeof value === 'string' && (AGENT_PROVIDERS as readonly string[]).includes(value)
}
/** DSH(DeepSeek Harness)原生档位(上游 722e45a,7 档词表)。与 Codex/Claude 档位
 *  不互通:它是子进程 `model/list` 上报的 reasoning effort 词表
 *  (off/minimal/low/medium/high/xhigh/max)。token-source-dsh 的目录刷新按本表硬校验。 */
export type DshReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export function isDshReasoningEffort(value: unknown): value is DshReasoningEffort {
  return typeof value === 'string' && ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value)
}
/** DSH 配置段未声明 `[deepseek-harness].effort` 时的 bootstrap 档位(03-01 冒烟
 *  deepseek-v4-* 的默认档即 high)。主会话档位目录与委派身份目录共用这一个常量
 *  —— 两侧都不回落 Codex 的 max。 */
export const DSH_BOOTSTRAP_EFFORT: DshReasoningEffort = 'high'
/** default 表示模型没有 effort 选择器，SDK 不发送 effort 参数。 */
export type ClaudeReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'default'
/** Antigravity CLI 把档位编进模型 slug（`gemini-4-neon-xhigh`）；default 表示 slug 没有档位后缀。 */
export type AgyReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'default'
/** 原生档位从低到高；目录按这个顺序列出。 */
export const AGY_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export function isAgyReasoningEffort(value: unknown): value is AgyReasoningEffort {
  return value === 'default' || typeof value === 'string' && (AGY_REASONING_EFFORTS as readonly string[]).includes(value)
}
export type AgentReasoningEffort = CodexReasoningEffort | ClaudeReasoningEffort | DshReasoningEffort | AgyReasoningEffort
/** Codex 的持续模式：交出结果后这一轮不结束，继续检查和改进，没事做时休眠。和 ultra 是同一个设置的两档，只能选一个。
 * 只有主会话能选，而且要订阅目录为该模型列出它：中转站不认它发出的参数，补录的模型无从确认，委派的调用方在等结果。 */
export const PERSISTENT_EFFORT = 'persistent'

/** 控制台额度数据源。
 * - codex: ChatGPT 登录窗口或 Codex 第三方 /v1/usage
 * - glm: GLM Coding Plan quota/limit
 * - provider: Claude 第三方 API 渠道余额(Grok 无痕 /v1/usage、CatCodex /api/usage/token)
 * - not_applicable: 官方 Claude 登录档等无可查询源
 */
export type AgentUsageSource = 'codex' | 'glm' | 'provider' | 'not_applicable'
export type CollabAgentStates = Record<string, { status?: string }>

export type CodexUserTextSettlement =
  | { kind: 'ack'; deliveryId: string; threadId: string; turnId: string | null }
  | { kind: 'rejected'; deliveryId: string; threadId: string | null; error: Error }

export type UserTextDispatch =
  // dsh 与 claude 同形:fire-and-forget 投递,无 settlement 同步点。
  | { kind: 'queued'; provider: 'claude' | 'dsh' | 'agy' }
  | { kind: 'rejected'; provider: AgentProvider; error: Error }
  | {
      // threadId 为 null 表示 pre-init 投递:线程尚未创建,init 成功后
      // 由 CodexProcess 就地绑定(读取方看到的是绑定后的实时值)。
      kind: 'turn_start_pending'
      provider: 'codex'
      deliveryId: string
      readonly threadId: string | null
      settlement: Promise<CodexUserTextSettlement>
    }

export type AgentResultEvent = {
  subtype?: string | null
  is_error?: boolean
  duration_ms?: number | null
  usage?: CodexUsage | null
  error?: string
  delivery_id?: string
  thread_id?: string
  turn_id?: string | null
  /** Backend-native fork anchor for the just-completed turn. null on failed,
   * interrupted, or malformed terminals(ff44afb:A checkpoint belongs to
   * exactly one clean turn)。 */
  checkpoint?: ConversationCheckpoint | null
  [key: string]: unknown
}

/** Claude 原生安全分类器拦截（stop_reason "refusal"）。`fallback`：原生已把这一轮
 * 改由 `fallbackModel` 重答；`scope: 'session'` 时整个原生会话从此停在降级模型，
 * 直到重新设置模型，`'local'` 只影响子 Agent / 旁支提问的那一次回复。`no_fallback`：
 * 没有降级模型，本轮直接结束。模型字段是 SDK 原样的模型 ID；`explanation` 是上游
 * 说明文字，只用于展示，不能解析。 */
export interface ModelRefusalNotice {
  kind: 'fallback' | 'no_fallback'
  scope: 'session' | 'local'
  originalModel: string | null
  fallbackModel: string | null
  category: string | null
  explanation: string | null
  /** 这条原生通知自己的 uuid；连续降级时后一条通知会在 `retracted` 里撤回前一条。 */
  uuid: string | null
  /** 原生 `retracted_message_uuids`：本次降级撤回的消息（含被取代的上一条降级通知）。 */
  retracted: string[]
}

/** Codex `model/rerouted`：这一轮实际由 `toModel` 回答，会话设置的模型不变；原生每轮至多报一次。 */
export interface ModelReroutedNotice {
  fromModel: string
  toModel: string
  /** 原生给的原因，目前只有 `highRiskCyberActivity`（上游只要回报了别的模型名就这么写，中转站也一样）。 */
  reason: string | null
}

/** A Codex retry keeps the logical task open while waiting or reconnecting. */
export interface AgentTurnRetry {
  phase: 'waiting' | 'retrying'
  attempt: number
  delayMs: number
  message: string
  reason?: 'capacity' | 'stream_disconnected' | 'compact_connection_failed' | 'transient_error' | 'quota'
}

export const CLAUDE_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'default'] as const
export const CLAUDE_EFFORT: ClaudeReasoningEffort = 'max'

export function isClaudeReasoningEffort(value: unknown): value is ClaudeReasoningEffort {
  return typeof value === 'string' && CLAUDE_REASONING_EFFORTS.includes(value as ClaudeReasoningEffort)
}

export function providerFromModel(model: string | null | undefined): AgentProvider {
  if (model?.startsWith('dsh:')) return 'dsh'
  return model?.startsWith('claude:') ? 'claude' : 'codex'
}

/** Quota source for the actual runtime profile. Claude login models and
 * non-GLM relays do not share GLM Coding Plan quota, so they must not inherit
 * the daemon-wide GLM snapshot merely because they use the Claude backend.
 * CatCodex 等 `claude:grok*` 走 provider 渠道余额(CCSwitch 兼容站点同样走这里)。
 * TokenSource 适配层 resolveUsageSource 与此同规则(token-source.ts 委托本函数,
 * 避免 agent-process ↔ token-source 循环依赖)。 */
export function usageSourceForAgent(
  provider: AgentProvider,
  model: string | null | undefined,
): AgentUsageSource {
  if (provider === 'codex') return 'codex'
  // D-09:DSH 是本地 deepseek 余额通道在本函数的**唯一接线点** —— 它复用官方
  // /user/balance 快照;[1m] 路由记账(路由级最大窗口 / 爆窗降级闩锁)与其无共享
  // 状态,那套记账仍只活在 claude-agent-process.ts,本 plan 不迁移、不搬运。
  if (provider === 'dsh') return 'provider'
  const m = model ?? ''
  if (/^claude:glm(?:$|[-_])/i.test(m)) return 'glm'
  // grok / grokcc / grok-*：Claude-only 第三方 Grok 路由，有独立余额接口。
  if (/^claude:grok/i.test(m)) return 'provider'
  // deepseek：官网 Anthropic 兼容端点,走官方 /user/balance 余额接口。
  if (/^claude:deepseek/i.test(m)) return 'provider'
  return 'not_applicable'
}

export function agentProviderLabel(provider: AgentProvider): string {
  return { claude: 'Claude', codex: 'Codex', dsh: 'DeepSeek Harness', agy: 'Antigravity' }[provider]
}

/** 主动 compact 时上下文不足、后端未触发压缩。这不是错误 —— 是"无需压缩"的正常
 *  情况,调用方(runCompactCommand)应显示 ⓘ 提示而非 ❌ 失败。claude 路由 /compact
 *  在 transcript 不足时返回 "Not enough messages to compact." 且不 emit compact_boundary,
 *  compactThread 据此抛出;codex 目前不发此错误。 */
export class NothingToCompactError extends Error {
  constructor(message = '上下文窗口充足，无需压缩') {
    super(message)
    this.name = 'NothingToCompactError'
  }
}

/** 提问的回答后端表达不了（Antigravity 的选项题答了选项之外的内容、又没有自由回答字段）：`sendPermissionResponse`
 *  据此抛出，什么都不回，提问仍在等待。主会话随即拒绝该提问并以原因收起面板；委派调用的 answer 报错，可以改答。 */
export class AnswerNotRepresentableError extends Error {}

/** A multi-step backend update can acknowledge the model before effort fails.
 * Null means unconfirmed, never an instruction to use a default value. */
export class ModelSettingsUpdateError extends Error {
  constructor(message: string, readonly confirmedModel: string | null, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ModelSettingsUpdateError'
  }
}

export interface AgentProcess extends EventEmitter {
  readonly provider: AgentProvider
  /** 该进程 spawn 时绑定的 token source id(= spawnEnv 注入 env 的那个 source)。
   *  GLM/DeepSeek/Claude 订阅同为 provider='claude' 但 env(base_url/凭据)不同;
   *  stopIdleMismatchedProcess 据此判定跨 source 切换要杀进程换 env(同 provider 也要杀)。
   *  null 仅用于不绑定来源的底层协议或控制查询。 */
  readonly tokenSourceId: string | null
  /** Claude only：这个进程给了模型一个工具，把话原样发给用户（`claude-user-message.ts`）；内容以 `assistant_text` 到达。 */
  readonly userMessageTool?: string | null
  sessionId: string | null
  lastAssistantUuid: string | null
  /** Canonical completed turn id when the backend exposes turn-granular forks (Codex). */
  lastCompletedTurnId?: string | null
  lastModel: string | null
  lastEffort: AgentReasoningEffort | null
  /** Claude only：原生因安全拦截把会话模型换成了降级模型。重新设置模型成功后清空；
   * 此时 Session 的持久选择仍是原模型，重选同一模型也必须真正下发。 */
  refusalFallback?: { originalModel: string | null; fallbackModel: string } | null
  /** 当前思考块的实时估计，不能用于计费或累计 token。 */
  lastThinkingTokens?: number | null
  lastUsage: CodexUsage | null
  lastTotalUsage: CodexUsage | null
  lastResult: CodexResultMeta
  lastContextWindow: number | null
  /** Claude 路径的当前上下文占用 = 输入侧 token(input + cache_read +
   * cache_creation,不含 output),直接取自 SDK modelUsage。Codex 路径不用,
   * 恒 null(继续走 lastUsage.total_tokens)。 */
  lastContextTokens: number | null
  /** Codex-only transient status; absent for other backends. */
  turnRetry?: AgentTurnRetry | null
  /** A managed Codex process can change account only after its native child has exited. */
  sourceRevision?(): string | null
  codexAccountSelectionMode?(): 'automatic' | 'manual' | null

  /** Start backend initialization. */
  sendInitialize(): void
  /** Backend readiness before accepting user input. Codex awaits its native
   * thread transaction; Claude awaits SDK setup and subscription validation,
   * without waiting for the stream init that requires the first input. */
  initializationPromise?(): Promise<void>
  /** Explicit waiting state releases the Session actor while quota resets; never claims native init. */
  quotaWaitPromise?(): Promise<void>
  /** Codex launch/persistence metadata. Claude does not use these hooks. */
  readonly launchKind?: 'fresh' | 'resume' | 'fork'
  /** Claude only: the saved conversation this process resumes in place (never a fork). Claude
   * reports `sessionId` with its first native message, which needs a first input; until then this
   * identifies a resumed conversation. Absent/null for fresh starts, forks and other backends. */
  readonly resumedSessionId?: string | null
  /** Antigravity only: the native conversation this process opened, published or not. A fresh conversation is created
   * right before the first prompt and published as `sessionId` only once that prompt is sent; a run cancelled in
   * between leaves an empty conversation in agy that delegated runs still register, so it stays out of the main rs list. */
  readonly openedSessionId?: string | null
  isConversationResumable?(): boolean
  conversationMaterializationBarrier?(): Promise<void> | null
  conversationMaterializationFailure?(): Error | null
  sendUserText(text: string, files?: string[], metadata?: { contextPrefix?: string }): UserTextDispatch
  /** Append guidance without interrupting the running task. False means no
   * native turn can accept it yet and nothing was submitted. Rejections must
   * surface to the caller; an uncertain submission must never be replayed.
   * The visible turn's trigger lets a backend distinguish an autonomous
   * turn claimed by Session from an otherwise idle initialization. */
  steerUserText?(text: string, files?: string[], inputId?: string, trigger?: AgentTurnTrigger): Promise<boolean>
  /** Claude only: a native turn is running that no input of ours started (cross-session message, task
   * notification, timer). `sendUserText` would abort it; `steerUserText` lets it take the input. */
  hasAutonomousTurn?(): boolean
  sendInterrupt(): void
  /** Distinguish local preprocessing from a submitted native turn on stop. */
  hasPendingNativeTurn?(): boolean
  sendPermissionResponse(
    requestId: string | number,
    decision: 'allow' | 'deny',
    payload?: { updatedInput?: Record<string, unknown>; updatedPermissions?: unknown; denyMessage?: string },
  ): void
  sendHookResponse(requestId: string, output?: object): void
  isAlive(): boolean
  /** Resolve only after the backend's real lifecycle has ended. Reject when
   *  TERM/KILL (Codex) or SDK close/abort (Claude) cannot confirm exit. */
  kill(timeoutMs?: number): Promise<void>

  listModels(): Promise<AgentModel[]>
  setModelSettings(model: string, effort: AgentReasoningEffort): Promise<void>
  compactThread(): Promise<void>
  /** Host ask 续作:把 tool result 塞回原生 thread(codex custom_tool_call_output);
   *  claude 侧为假注入(drain 成下一条 user frame 文本前缀)。 */
  injectThreadItems(items: any[]): Promise<void>
  /** codex:在现有 app-server 连接上读账号额度(read 端点,权威多桶);
   *  claude:无此通道,返回 null(session 的额度走 token source)。 */
  readRateLimits?(): Promise<any>
  /** 后端自报的实时后台进程数(不含子 Agent),供 hi/bl 状态行:Claude 取 SDK
   *  `background_tasks_changed` 电平,Codex 查询主线程后台终端。尚未收到电平时
   *  resolve undefined,调用方退回任务卡跟踪;读不到实时集合时 reject。 */
  backgroundProcessCount?(): Promise<number | undefined>
  /** Claude: an already scheduled read of this specific child run, if any. */
  pendingChildSettings?(taskId: string, toolUseId?: string): Promise<void> | undefined
}

/** 跨后端模型目录条目:档位词表按后端放宽(Codex 的 none..ultra 与 DSH 的
 *  off..max 不共享),其余字段沿用 Codex 目录形状(上游 722e45a)。 */
export interface AgentModel extends Omit<CodexModel, 'supportedReasoningEfforts' | 'defaultReasoningEffort'> {
  supportedReasoningEfforts: Array<{ reasoningEffort: AgentReasoningEffort; description: string }>
  defaultReasoningEffort: AgentReasoningEffort | null
}

export type AgentProcessEventMap = {
  error: Error
  init: any
  /** The backend has durably materialized this conversation. For fresh Codex
   * threads this is later than thread/start + init. */
  conversation_materialized: { session_id: string; source: string }
  conversation_materialization_failed: {
    session_id: string
    path: string | null
    source: string
    error: Error
  }
  turn_started: { turn_id?: string | null; thread_id?: string | null; retry?: boolean }
  turn_retry: AgentTurnRetry
  /** Native input consumption, continuation, or cancellation failed. `inputId` names the steering input the
   * backend explicitly rejected (Antigravity CLI): it was not delivered and must not wait for consumption. */
  turn_input_error: { error: string; inputId?: string }
  /** Native execution reached this submitted input. Emitted in output order;
   * the transport acknowledgement alone is not a consumption boundary. */
  user_input_consumed: { inputId: string }
  /** Local preprocessing finished and the initial input entered the native queue. */
  user_input_submitted: Record<string, never>
  /** The next native non-user item starts. Consecutive consumed inputs before
   * this boundary share one card, even when delivered in separate RPC frames. */
  input_batch_end: { itemId: string }
  thinking_progress: { estimatedTokens: number }
  /** Codex only：主 Agent 用原生休眠工具等一段时间（`durationMs` 读不到时为 null）。到点或收到新消息就醒，随后是 `sleep_ended`。 */
  sleep_started: { id: string; durationMs: number | null }
  sleep_ended: { id: string }
  /** Claude only：安全分类器拦截了一次回复（见 ModelRefusalNotice）。 */
  model_refusal: ModelRefusalNotice
  /** Claude only：磁盘写满或配额用完，有对话记录没存下来，续接后会缺这一段。原生在退出前才报告。 */
  session_writes_lost: { errorCode: string | null }
  /** Codex only：上游换了模型来回答这一轮（见 ModelReroutedNotice）。 */
  model_rerouted: ModelReroutedNotice
  /** Selection succeeded; diagnostics describe unused accounts and are for logs, not proactive alerts. */
  codex_account_changed: { accountId: string; previousAccountId: string | null; diagnostics: string[] }
  token_usage: TokenUsageUpdated
  turn_plan_updated: TurnPlanUpdated
  plan_delta: PlanDelta
  context_compacted: ContextCompactedNotification
  rate_limits_updated: any
  thread_goal_updated: ThreadGoal
  thread_goal_cleared: any
  /** A backend dequeued autonomous work (Claude Cron, a DSH continuation, or Antigravity CLI waking up on its own
   * after a daemon task ended or a cron fired). Unlike a daemon user write, this has no pending input claim, so
   * Session must open its own card. `trigger` picks the card banner (default: a scheduled wake-up). */
  scheduled_turn_input: { text: string; promptId: string | null; trigger?: 'scheduled_wakeup' | 'bg_task_resume' }
  /** parentToolUseId 非空 = 子 agent 的正文块。它必须与子 agent 工具事件
   *  一样保留归属，Session 不得把它追加到主 Agent 对话卡。 */
  assistant_text: { uuid?: string; text: string; parentToolUseId: string | null }
  assistant_block_stop: { index?: string; parentToolUseId: string | null }
  /** parentToolUseId 非空 = 子 agent 内的调用,session 只累积进后台 task steps,
   *  不上主卡(与 codex isSubagentThread 分流同构)。 */
  tool_use: { id: string; name: string; input: any; parentToolUseId: string | null }
  tool_result: { tool_use_id: string; content: any; is_error: boolean; parentToolUseId: string | null }
  subagent_activity: {
    activityId: string
    agentThreadId: string
    agentPath: string | null
    kind: string
  }
  collab_agent_state: { toolUseId: string; agentsStates: CollabAgentStates }
  can_use_tool: CanUseToolRequest
  hook_callback: HookCallbackRequest
  /** 后台任务/子 agent 生命周期(claude: SDK task_* 消息族;codex: collab 状态机
   *  翻译)。session 据此维护双池(active/pending)驱动主卡页脚后的后台任务面板。 */
  bg_task_started: BgTaskStartedEvent
  bg_task_progress: BgTaskProgressEvent
  bg_task_updated: BgTaskUpdatedEvent
  bg_task_settled: BgTaskSettledEvent
  /** Claude SDK `background_tasks_changed` 电平快照（当前存活的全部后台任务 ID）：用于清理漏掉结算事件的僵尸后台项。 */
  bg_tasks_level: { activeTaskIds: string[] }
  /** 子 agent 过程步骤(codex: 子线程 item 按 thread_id 归属;claude 走
   *  tool_use/tool_result 的 parentToolUseId 路径,不发此事件)。 */
  subagent_step: { thread_id: string; item_id: string; tool: string; phase: 'started' | 'completed'; brief: string }
  result: any
  /** `reason` 是给用户看的退出原因（如 Antigravity CLI 的 stderr 摘要与登录提示），只用于展示，不写日志。 */
  exit: { code: number | null; signal: string | null; expected: boolean; reason?: string }
}
