/** Native task state and compact rows for the main conversation card (plus
 * legacy panel helpers retained for compatibility).
 * Children are visible on start; ordinary foreground commands stay in pending
 * until the backend marks them backgrounded or the main thread advances.
 */

import type {
  BgTaskStartedEvent,
  BgTaskProgressEvent,
  BgTaskUpdatedEvent,
  BgTaskSettledEvent,
  BgTaskStatus,
} from '../claude-agent-process'
import { fmtElapsed, liveElapsed, type LiveElapsedMode } from './format'
import { sliceWholeCharacters } from '../markdown-code'
import { escapeInlineMarkdown } from './account-usage'
import { ELEMENTS, sanitizeMarkdownForCardKit } from './elements'
import { claudeModelDisplayName } from './model-refusal'
import {
  boundedResultBytes, cardJsonBytes, compactTaskContent,
  TASK_ERROR_PREVIEW_BYTES, TASK_MIN_PREVIEW_BYTES, TASK_PANEL_MAX_BYTES, TASK_RESULT_PREVIEW_BYTES,
} from './task-content'
import { formatDuration } from './duration'
import { shellCommandDescription } from './shell-command'
import { agentCardTaskKindLabel, agentCardTaskKindName, type AgentCardTaskKind } from './task-kind'
import { summarizeToolInput } from './tool'

export type { BgTaskStatus }

/** 后台任务种类,归一化自 SDK task_type + subagent_type 推断。 */
export type BgTaskType = 'subagent' | 'shell' | 'monitor' | 'workflow' | 'unknown'

/** 一条后台任务的累积视图,session 以 task_id 为 key 维护一份数组。 */
export interface BgTaskEntry {
  id: string
  /** Stable presentation identity, retained when the SDK supplies its task/tool ids. */
  displayId?: string
  toolUseId?: string
  type: BgTaskType
  description: string
  /** 任务标题(启动那刻的说明),行标题只用它;进度只更新 description。 */
  title?: string
  /** 后端报告的任务模型。普通后台命令可能没有模型。 */
  model?: string
  /** 子代理自己的推理档位，可能在模型名之后才上报。 */
  effort?: string
  subagentType?: string
  workflowName?: string
  /** 子代理的任务正文，启动时未知的可以后补。 */
  prompt?: string
  status: BgTaskStatus
  /** 任务启动时刻(ms) —— 算运行时长的起点。 */
  startedAt: number
  usage?: { total_tokens: number; tool_uses: number; duration_ms: number }
  lastToolName?: string
  summary?: string
  error?: string
  isBackgrounded?: boolean
  /** SDK 明确声明为前台阻塞执行（is_backgrounded: false），主线程推进时不误提升为后台，仅允许 task_updated 显式后台化。 */
  explicitForeground?: boolean
  /** 常驻后台进程或监控器（不预期随当前任务结束自行退出，没有人在等它）。 */
  daemon?: boolean
  /** isBackgrounded 来自真后台信号（is_backgrounded 事件 / 主线程推进 / 后台化提升），
   *  而不是本地「子 Agent 一律当后台行展示」的默认值：前台子 Agent 随回合 result 结算时靠它区分。 */
  explicitBackground?: boolean
  /** 启动/激活该任务时的会话 turnNo，用于区分本轮新发起的子任务与跨轮遗留的旧后台进程。 */
  originTurnNo?: number
  /** 子 Agent 结束了一轮、在等它自己启动的后台工作（Claude：原生之后会唤醒它，同一任务再次汇报）：
   *  任务没有结束，行保持运行中；它剩下的工作是一条可能不会结束的后台命令。 */
  waiting?: boolean
  /** 终态时刻(ms);终态时长 = endTime - startedAt。 */
  endTime?: number
  /** 子 agent 逐步工具调用(按 parent_tool_use_id 归属),trim 到最近 ~1000 字。 */
  steps: BgTaskStep[]
  /** warm-resume 从档案复活的续跑条目(panel 标题标「(续跑)」)。 */
  resumed?: boolean
}

/** 一步工具调用的简述(tool_use 到达时建,tool_result 到达时回填结果)。 */
export interface BgTaskStep {
  /** 关联的 tool_use id —— tool_result 到达时按它回填结果摘要到同一 step。 */
  toolUseId: string
  tool: string
  /** 单行简述:`工具 输入摘要` 或 `工具 输入摘要 → 结果摘要`(result 回填后)。 */
  brief: string
}

/** 后台任务累积库 —— 双池结构,session 以此为单一可变状态。
 *  - active:已确认后台(workflow/monitor 白名单,或收到 is_backgrounded:true 提升),
 *    驱动主卡的后台任务行。
 *  - pending:观察池。尚未确认后台化的普通命令,
 *    不渲染;等 task_updated.is_backgrounded=true 提升到 active,或 task_settled 时丢弃。 */
export interface BgStore {
  active: BgTaskEntry[]
  pending: BgTaskEntry[]
}

/** 空库 —— session 初始化 / settle 后复位用。 */
export function emptyBgStore(): BgStore {
  return { active: [], pending: [] }
}

/** FNV-1a 32bit → base36 short id hash for Feishu element_id compliance (≤20 chars). */
export function shortIdHash(id: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

export const BG_ELEMENTS = {
  panel: (id: string) => `bg_${shortIdHash(id)}`,
  body: (id: string) => `bgb_${shortIdHash(id)}`,
  fold: 'bg_fold',
  foldBody: 'bg_fold_body',
  migrated: 'bg_migrated',
} as const

/** 活卡里保留为独立 panel 的最近终态任务条数(能看到命令名+状态);更早的终态
 *  任务折进 bg_fold 汇总 panel。取 2:常见「跑完 A→跑 B→跑 C」串行后台命令时,
 *  能瞥见刚跑完的两条,再老的收起来。 */
export const BG_FOLD_KEEP = 2

/** 旧卡上的未完成项迁到群尾新卡后留下的说明，避免共享卡变成空消息。(上游 v0.21.26) */
export function backgroundMigratedElement(): object {
  return {
    tag: 'markdown',
    element_id: BG_ELEMENTS.migrated,
    content: '↪ 未完成任务已迁至对话末尾的最新卡片',
  }
}

// ── 归一化 / 判定 ────────────────────────────────────────────────────

/** 任务卡与 hi/bl 计数共用的种类判定(含 SDK `background_tasks_changed` 电平条目)。 */
export function bgTaskTypeOf(taskType?: string, subagentType?: string): BgTaskType {
  // SDK 实测 task_type 带 local_ 前缀:local_agent / local_bash / local_workflow。
  const t = taskType ?? ''
  if (t === 'agent' || t === 'subagent' || t === 'local_agent' || t === 'in_process_teammate' || t === 'remote_agent') return 'subagent'
  if (t === 'shell' || t === 'local_bash' || t === 'local_shell') return 'shell'
  if (t === 'monitor' || t === 'local_monitor' || t === 'monitor_mcp' || t === 'monitor_ws') return 'monitor'
  if (t === 'workflow' || t === 'local_workflow') return 'workflow'
  if (subagentType) return 'subagent'
  return 'unknown'
}

/** 天生入卡的 task_type:workflow / monitor 是 fire-and-forget 后台执行模型;
 *  subagent(Task 工具派的具名子agent)是实质工作,即便前台执行也值得单独建卡
 *  显示进度。三者 task_started 即入 active。shell(前台裸 bash)/ unknown 仍是
 *  噪音源,先落 pending 观察池,等 is_backgrounded:true(Ctrl+B)才提升。 */
function isInherentlyBackground(type: BgTaskType): boolean {
  return type === 'workflow' || type === 'monitor' || type === 'subagent'
}

/** 终态:不再变化,不再占活跃计数。running / pending / paused 都算活跃。 */
export function isBgTerminal(t: BgTaskEntry): boolean {
  return t.status === 'completed' || t.status === 'failed' || t.status === 'killed'
}

/** 是否还有活跃任务。 */
export function hasActiveBgTask(tasks: BgTaskEntry[]): boolean {
  return tasks.some(t => !isBgTerminal(t))
}

/** 终态任务拆分:最近 keep 条留作独立 panel(命令名+状态常驻可见),更早的折进
 *  bg_fold 汇总 panel。按 endTime 降序取最近 keep 条(endTime 缺失退回 startedAt,
 *  再退回原顺序;sort 稳定)。终态任务已冻结,成员集合即决定一切,无竞态。
 *  ≤ keep 条时 older 为空(不建 fold panel,行为同改动前)。 */
export function splitTerminal(
  tasks: BgTaskEntry[],
  keep: number = BG_FOLD_KEEP,
): { recent: BgTaskEntry[]; older: BgTaskEntry[] } {
  const terminal = tasks.filter(isBgTerminal)
  if (terminal.length <= keep) return { recent: terminal, older: [] }
  const order = [...terminal].sort((a, b) => {
    const ea = a.endTime ?? a.startedAt
    const eb = b.endTime ?? b.startedAt
    return eb - ea
  })
  return { recent: order.slice(0, keep), older: order.slice(keep) }
}

/** 该后台任务是否仍应阻塞完成加急通知：
 *  - 已终态、Codex 停泊待续输入（paused）不阻塞；
 *  - 常驻任务（daemon=true 或 monitor）按设计持续运行、不预期退出，不阻塞；
 *  - 给出当前收尾 turnNo 时，更早轮次遗留的跨轮后台进程不阻塞当前轮次的完成通知。 */
export function isNoticeBlockingBgTask(t: BgTaskEntry, turnNo?: number): boolean {
  if (isBgTerminal(t) || t.status === 'paused') return false
  if (t.daemon === true || t.type === 'monitor') return false
  if (turnNo !== undefined && t.originTurnNo !== undefined && t.originTurnNo < turnNo) return false
  return true
}

/** 还在跑、用户在等它结束的后台工作：不含 Codex 停泊待续输入（paused）的子 Agent 和按设计持续运行的常驻任务
 *  （daemon 或 monitor）。会话空闲时进程意外退出，据此判断用户是否还在等结果。 */
export function isAwaitedBgTask(t: BgTaskEntry): boolean {
  return !isBgTerminal(t) && t.status !== 'paused' && t.daemon !== true && t.type !== 'monitor'
}

// ── 累积器(纯函数,不可变更新;now 默认 Date.now()) ────────────────────

function singleLine(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') || undefined : undefined
}

function taskText(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

export function applyBgTaskStarted(
  store: BgStore,
  e: BgTaskStartedEvent,
  now: number = Date.now(),
): BgStore {
  const type = bgTaskTypeOf(e.task_type, e.subagent_type)
  const daemon = e.daemon === true || type === 'monitor'
  const explicitBackground = e.is_backgrounded === true
  const confirmedBackground = e.is_backgrounded === true || isInherentlyBackground(type)
  const explicitForeground = e.is_backgrounded === false && !isInherentlyBackground(type)
  // A native Agent/Task tool can precede the SDK's task id. Its tool_use_id
  // keeps that same panel and accumulated steps when the real id arrives.
  const matches = (t: BgTaskEntry): boolean => t.id === e.task_id
    || !!e.tool_use_id && t.toolUseId === e.tool_use_id
  const inActive = store.active.some(matches)
  const inPending = store.pending.some(matches)
  // 已知 task 补全字段；新确认的子 Agent 或显式后台任务直接展示。
  if (inActive || inPending) {
    const patchField = (t: BgTaskEntry): BgTaskEntry => ({
      ...t,
      ...(isBgTerminal(t) ? {
        status: 'running' as const, startedAt: now, endTime: undefined,
        summary: undefined, error: undefined, usage: undefined, steps: [],
        isBackgrounded: confirmedBackground ? true : undefined,
        explicitForeground: explicitForeground ? true : undefined,
        explicitBackground: explicitBackground || undefined,
        daemon: daemon || undefined, originTurnNo: undefined,
      } : {
        ...(confirmedBackground
          ? { isBackgrounded: true, explicitForeground: undefined }
          : explicitForeground
            ? { explicitForeground: true }
            : {}),
        ...(explicitBackground ? { explicitBackground: true } : {}),
        ...(e.daemon !== undefined ? { daemon: e.daemon } : daemon ? { daemon: true } : {}),
      }),
      // 新的一次运行开始：等待结束，行回到正在执行。
      waiting: undefined,
      id: e.task_id,
      type: type === 'unknown' ? t.type : type,
      toolUseId: e.tool_use_id ?? t.toolUseId,
      description: e.description || t.description,
      // started is the task's identity (including late 补名); progress never
      // touches the title, so the row keeps naming the task.
      title: e.description || t.title || t.description,
      model: singleLine(e.model) ?? t.model,
      effort: singleLine(e.effort) ?? (isBgTerminal(t) ? undefined : t.effort),
      subagentType: e.subagent_type ?? t.subagentType,
      workflowName: e.workflow_name ?? t.workflowName,
      // 同一运行的 SDK 补报可以为空。任务 ID 复用时不能把上一轮的指令当成新任务。
      prompt: taskText(e.prompt) ?? (isBgTerminal(t) ? undefined : t.prompt),
    })
    if (inPending && (type === 'subagent' || confirmedBackground)) return {
      active: [...store.active, ...store.pending.filter(matches).map(patchField)],
      pending: store.pending.filter(t => !matches(t)),
    }
    return {
      active: inActive ? store.active.map(t => matches(t) ? patchField(t) : t) : store.active,
      pending: inPending ? store.pending.map(t => matches(t) ? patchField(t) : t) : store.pending,
    }
  }
  // 子 Agent、workflow、monitor 与显式后台任务直接展示；普通前台命令先观察。
  const entry: BgTaskEntry = {
    id: e.task_id,
    displayId: e.tool_use_id ?? e.task_id,
    toolUseId: e.tool_use_id,
    type,
    description: e.description,
    title: e.description,
    model: singleLine(e.model),
    effort: singleLine(e.effort),
    subagentType: e.subagent_type,
    workflowName: e.workflow_name,
    prompt: taskText(e.prompt),
    status: 'running',
    startedAt: now,
    steps: [],
    ...(confirmedBackground ? { isBackgrounded: true } : explicitForeground ? { explicitForeground: true } : {}),
    ...(explicitBackground ? { explicitBackground: true } : {}),
    ...(daemon ? { daemon: true } : {}),
  }
  return type === 'subagent' || confirmedBackground
    ? { active: [...store.active, entry], pending: store.pending }
    : { active: store.active, pending: [...store.pending, entry] }
}

export function applyBgTaskProgress(store: BgStore, e: BgTaskProgressEvent): BgStore {
  const inActive = store.active.some(t => t.id === e.task_id)
  const inPending = store.pending.some(t => t.id === e.task_id)
  if (!inActive && !inPending) return store
  const patchField = (t: BgTaskEntry): BgTaskEntry => ({
    ...t,
    // `description` is the live detail; the row header reads `title`, captured
    // when the task started, so progress cannot rename the task.
    description: e.description ?? t.description,
    subagentType: e.subagent_type ?? t.subagentType,
    usage: e.usage ?? t.usage,
    lastToolName: e.last_tool_name ?? t.lastToolName,
    summary: e.summary ?? t.summary,
    status: t.status === 'pending' ? 'running' : t.status,
  })
  return {
    active: inActive ? store.active.map(t => t.id === e.task_id ? patchField(t) : t) : store.active,
    pending: inPending ? store.pending.map(t => t.id === e.task_id ? patchField(t) : t) : store.pending,
  }
}

export function applyBgTaskUpdated(store: BgStore, e: BgTaskUpdatedEvent): BgStore {
  const idxPending = store.pending.findIndex(t => t.id === e.task_id)
  const p = e.patch
  const updatedText = (t: BgTaskEntry) => ({
    // 标题补报时一并替换启动占位，保留已独立更新的进度。
    description: p.description ?? (t.description === t.title ? p.title : undefined) ?? t.description,
    title: p.title ?? t.title,
    prompt: taskText(p.prompt) ?? t.prompt,
    model: singleLine(p.model) ?? t.model,
    effort: singleLine(p.effort) ?? t.effort,
  })
  // 前台 task 被后台化(is_backgrounded:true) —— 提升到 active,带 steps。
  // 「观察池 → 入卡」的唯一路径。SDK 触发:Ctrl+B / background_tasks 控制请求 /
  // background:true 子 agent 被标记后台。
  if (p.is_backgrounded === true && idxPending >= 0) {
    const entry = store.pending[idxPending]
    const promoted: BgTaskEntry = {
      ...entry,
      isBackgrounded: true,
      explicitBackground: true,
      explicitForeground: undefined,
      ...(p.daemon !== undefined ? { daemon: p.daemon } : {}),
      ...(p.waiting !== undefined ? { waiting: p.waiting || undefined } : {}),
      status: p.status ?? entry.status,
      ...updatedText(entry),
      error: p.error ?? entry.error,
      endTime: p.end_time ?? entry.endTime,
    }
    return {
      active: [...store.active, promoted],
      pending: store.pending.filter(t => t.id !== e.task_id),
    }
  }
  const inActive = store.active.some(t => t.id === e.task_id)
  const inPending = idxPending >= 0
  // 已在 active 的非提升 patch(status/error 等),或已在 pending 的 patch(不提升)。
  if (inActive || inPending) {
    const terminalPatch = p.status === 'completed' || p.status === 'failed' || p.status === 'killed'
    const patchField = (t: BgTaskEntry): BgTaskEntry => ({
      ...t,
      status: p.status ?? t.status,
      ...updatedText(t),
      error: p.error ?? t.error,
      isBackgrounded: p.is_backgrounded ?? t.isBackgrounded,
      ...(p.is_backgrounded === true ? { explicitBackground: true } : {}),
      ...(p.is_backgrounded === true ? { explicitForeground: undefined } : {}),
      ...(p.daemon !== undefined ? { daemon: p.daemon } : {}),
      // 终态不再是等待；等待中的行还没结束，之前随“本轮结束”记下的结束时刻作废。
      ...(terminalPatch ? { waiting: undefined } : p.waiting !== undefined ? { waiting: p.waiting || undefined } : {}),
      endTime: p.waiting === true && !terminalPatch ? undefined : p.end_time ?? t.endTime,
    })
    return {
      active: inActive ? store.active.map(t => t.id === e.task_id ? patchField(t) : t) : store.active,
      pending: inPending ? store.pending.map(t => t.id === e.task_id ? patchField(t) : t) : store.pending,
    }
  }
  // 未知 task:no-op。没 started 也没后台化信号的 task 不凭空入卡(no-fallback)。
  return store
}

/** 主线程推进信号(新的主线程 tool_use / 新的 assistant 段定稿)到达:pending 观察
 *  池里的 task 都没在阻塞主线程(主 agent 还在往前走) —— 判为后台,提升入 active。
 *  控制流事实判据,不依赖 SDK 回传 is_backgrounded:run_in_background 的 Bash、
 *  后台子 agent 都靠它入卡。前台 task 不会被误提 —— 它的 task_settled 先于主线程
 *  下一个动作到达,pending 已清空。 */
export function promotePendingOnAdvance(store: BgStore): BgStore {
  if (store.pending.length === 0) return store
  const toPromote = store.pending.filter(t => t.explicitForeground !== true)
  if (toPromote.length === 0) return store
  return {
    active: [...store.active, ...toPromote.map(t => ({ ...t, isBackgrounded: true, explicitBackground: true, explicitForeground: undefined }))],
    pending: store.pending.filter(t => t.explicitForeground === true),
  }
}

export function applyBgTaskSettled(
  store: BgStore,
  e: BgTaskSettledEvent,
  now: number = Date.now(),
): BgStore {
  const mapped: BgTaskStatus = e.status === 'completed' ? 'completed'
    : e.status === 'failed' ? 'failed'
    : 'killed'
  // 前台 task 结算,从未后台化 —— 不进卡,直接从观察池丢。这是治「随便跑个命令就
  // 冒一项」的关键:前台命令从 pending 移除,不进 active 不渲染。
  if (store.pending.some(t => t.id === e.task_id)) {
    return { active: store.active, pending: store.pending.filter(t => t.id !== e.task_id) }
  }
  // 在 active:结算成墓碑(终态任务留在卡里显示「用时/失败 Ns」)。
  if (store.active.some(t => t.id === e.task_id)) {
    return {
      active: store.active.map(t => t.id === e.task_id
        ? { ...t, status: mapped, waiting: undefined, usage: e.usage ?? t.usage, summary: e.summary ?? t.summary, endTime: t.endTime ?? now }
        : t),
      pending: store.pending,
    }
  }
  // 未知 task 终态:no-op。漏接 started 的前台命令结算不该冒充后台任务(no-fallback)。
  return store
}

// ── 已结算 agent 档案(warm-resume 复活) ──────────────────────────────
// SendMessage 热续跑刚完成的 agent 时("was stopped (completed); resumed it"),
// SDK 不重发 task_started(冷续跑 "resumed from transcript" 才发),运行期最多
// 只有 progress/updated,甚至只有最终 task_notification。卡沉降清池后这些事件
// 全命中 unknown no-op → 续跑全程隐形。档案在清池时留下 agent 的「名片」,
// unknown 事件命中档案即以「续跑」条目复活;shell 等不入档案,前台命令噪音的
// no-fallback 语义不回归。

export interface BgArchiveEntry {
  id: string
  toolUseId?: string
  subagentType?: string
  description: string
}

const BG_ARCHIVE_CAP = 50

/** 清池(settle/migrate)时调用:终态 subagent 条目存入档案。同 id 取最新;
 *  超 cap 丢最旧。 */
export function archiveTerminalAgents(
  archive: BgArchiveEntry[],
  tasks: BgTaskEntry[],
  cap = BG_ARCHIVE_CAP,
): BgArchiveEntry[] {
  const adds = tasks
    .filter(t => t.type === 'subagent' && isBgTerminal(t))
    .map(t => ({ id: t.id, toolUseId: t.toolUseId, subagentType: t.subagentType, description: t.description }))
  if (adds.length === 0) return archive
  const ids = new Set(adds.map(a => a.id))
  const merged = [...archive.filter(a => !ids.has(a.id)), ...adds]
  return merged.length <= cap ? merged : merged.slice(merged.length - cap)
}

/** 续跑复活(running):taskId 命中档案 → 以档案身份建 running 条目(resumed 标记,
 *  startedAt=now 是本次续跑起点,steps 清零,保留 toolUseId 供 steps 归属);
 *  未命中 → null。 */
export function resurrectRunning(
  archive: BgArchiveEntry[],
  taskId: string,
  now: number = Date.now(),
): BgTaskEntry | null {
  const a = archive.find(x => x.id === taskId)
  if (!a) return null
  return {
    id: a.id, toolUseId: a.toolUseId, type: 'subagent',
    description: a.description, subagentType: a.subagentType,
    status: 'running', startedAt: now, steps: [],
    isBackgrounded: true, resumed: true,
  }
}

/** 续跑只收到终态(运行期零事件):命中档案 → 直接建终态墓碑条目(时长尽力取
 *  usage.duration_ms);未命中 → null。 */
export function resurrectSettled(
  archive: BgArchiveEntry[],
  e: BgTaskSettledEvent,
  now: number = Date.now(),
): BgTaskEntry | null {
  const a = archive.find(x => x.id === e.task_id)
  if (!a) return null
  const status: BgTaskStatus = e.status === 'completed' ? 'completed'
    : e.status === 'failed' ? 'failed'
    : 'killed'
  return {
    id: a.id, toolUseId: a.toolUseId, type: 'subagent',
    description: a.description, subagentType: a.subagentType,
    status, startedAt: now, endTime: now, steps: [],
    usage: e.usage, summary: e.summary,
    isBackgrounded: true, resumed: true,
  }
}

// ── 子 agent 逐步工具调用(parent_tool_use_id 关联) ────────────────────

const STEP_CHAR_BUDGET = 1000

/** 从最新 step 往回累加 brief 长度,超出 budget 丢最旧的 —— 保留最新的 ~1000 字过程。 */
function trimSteps(steps: BgTaskStep[]): BgTaskStep[] {
  let total = 0
  let keepFrom = 0
  for (let i = steps.length - 1; i >= 0; i--) {
    total += steps[i].brief.length + 5
    if (total > STEP_CHAR_BUDGET) { keepFrom = i + 1; break }
  }
  return keepFrom === 0 ? steps : steps.slice(keepFrom)
}

function briefInput(name: string, input: any): string {
  const s = (x: unknown): string => typeof x === 'string' ? x : ''
  switch (name) {
    // 与主卡工具面板共用 shell-command 解析:Windows PowerShell 包装 / desc 注释
    // 统一剥掉,steps 里显示中文说明而非 powershell.exe 路径。
    case 'Bash': return shellCommandDescription(s(input?.command)) || '(空命令)'
    case 'Read': return s(input?.file_path)
    case 'Edit': return s(input?.file_path)
    case 'Write': return s(input?.file_path)
    case 'Grep': return `"${s(input?.pattern)}" in ${s(input?.path ?? '.')}`
    case 'Glob': return `"${s(input?.pattern)}"`
    case 'Task': return s(input?.description)
    case 'WebSearch': return `"${s(input?.query)}"`
    default: return JSON.stringify(input ?? {}).replace(/\s+/g, ' ').slice(0, 60)
  }
}

function briefResult(content: unknown, isError: boolean): string {
  // DSH 与 MCP 的后台工具返回内容块;共享进程契约也允许纯文本与结构化值。
  // 与主工具卡路径同规:文本块拼接,其它形状退化为 JSON 摘要,任何输入不抛
  // (上游 722e45a:后台工具返回内容块不再 .replace 崩)。
  const output = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block: any) => typeof block?.text === 'string' ? block.text : JSON.stringify(block)).join('\n')
      : JSON.stringify(content)
  const c = (output ?? 'MISS').replace(/\s+/g, ' ').trim()
  return isError ? `❌ ${c.slice(0, 80)}` : c.slice(0, 80)
}

/** tool_use 到达:parent_tool_use_id 匹配的 task 追加一步(无结果)。主线程工具
 *  (parentToolUseId 为 null/undefined)或无归属 task 跳过 —— 返回原 store 引用。
 *  两池同时按归属累积；子 Agent 在 active，观察池中的任务提升时保留 steps。 */
export function applyBgToolUse(
  store: BgStore,
  parentToolUseId: string | null | undefined,
  toolUseId: string,
  name: string,
  input: any,
): BgStore {
  if (!parentToolUseId) return store
  const inActive = store.active.some(t => t.toolUseId === parentToolUseId)
  const inPending = store.pending.some(t => t.toolUseId === parentToolUseId)
  if (!inActive && !inPending) return store
  const acc = (tasks: BgTaskEntry[]): BgTaskEntry[] => tasks.map(t => t.toolUseId === parentToolUseId
    ? { ...t, steps: trimSteps([...t.steps, { toolUseId, tool: name, brief: `${name} ${briefInput(name, input)}`.trim() }]) }
    : t)
  return {
    active: inActive ? acc(store.active) : store.active,
    pending: inPending ? acc(store.pending) : store.pending,
  }
}

/** Codex 子 agent 过程步骤(按 thread_id 直接归属,codex 无 parent_tool_use_id):
 *  started 追加一步,completed 按 item_id 回填结果段。双池同查。 */
export function applySubagentStep(
  store: BgStore,
  threadId: string,
  itemId: string,
  tool: string,
  phase: 'started' | 'completed',
  brief: string,
): BgStore {
  const inActive = store.active.some(t => t.id === threadId)
  const inPending = store.pending.some(t => t.id === threadId)
  if (!inActive && !inPending) return store
  const acc = (tasks: BgTaskEntry[]): BgTaskEntry[] => tasks.map(t => {
    if (t.id !== threadId) return t
    if (phase === 'started') {
      return { ...t, steps: trimSteps([...t.steps, { toolUseId: itemId, tool, brief: `${tool} ${brief}`.trim() }]) }
    }
    // completed:同 item 的 step 追加结果段;item 无对应 step(漏 started)则补一步。
    let matched = false
    const steps = t.steps.map(s => {
      if (matched || s.toolUseId !== itemId) return s
      matched = true
      return { ...s, brief: brief ? `${s.brief} ${brief}` : s.brief }
    })
    if (!matched && brief) steps.push({ toolUseId: itemId, tool, brief: `${tool} ${brief}`.trim() })
    return { ...t, steps: trimSteps(steps) }
  })
  return {
    active: inActive ? acc(store.active) : store.active,
    pending: inPending ? acc(store.pending) : store.pending,
  }
}

/** 子 agent 过程步骤的单行简报(后台卡 steps 展示用)。codex 翻译层
 *  emitSubagentStep 以 mapStartedItem/mapCompletedItem 的产出调用;放 cards 层
 *  与 briefInput/briefResult 同族(纯展示函数,上游 cf41941 位于 codex-process)。 */
export function subagentStepBrief(name: string, input: any, output?: string): string {
  const s = (x: unknown): string => typeof x === 'string' ? x : ''
  switch (name) {
    case 'Bash': {
      // completed 的 output 是命令输出,取首行;started 显示命令本身。
      if (output != null) {
        const c = output.replace(/\s+/g, ' ').trim()
        return c ? `→ ${c.slice(0, 60)}` : ''
      }
      // 与主卡工具面板共用 shell-command 解析,Windows PowerShell 包装 / desc
      // 注释统一剥掉,后台卡 steps 显示中文说明而非 powershell.exe 路径。
      return shellCommandDescription(s(input?.command)) || '(空命令)'
    }
    case 'FileChange': {
      const changes = Array.isArray(input?.changes) ? input.changes.length : 0
      if (output != null) {
        // completed:output 是 changes JSON —— 重复 started 的信息,显示应用状态。
        return ''
      }
      return changes > 0 ? `改 ${changes} 个文件` : '文件变更'
    }
    case 'MCP': return `${s(input?.server)}/${s(input?.tool)}`.slice(0, 60)
    case 'WebSearch': return `"${s(input?.query).slice(0, 50)}"`
    default: {
      if (output != null) {
        const c = output.replace(/\s+/g, ' ').trim()
        return c ? `→ ${c.slice(0, 60)}` : ''
      }
      return JSON.stringify(input ?? {}).replace(/\s+/g, ' ').slice(0, 60)
    }
  }
}

/** tool_result 到达:按 tool_use_id 回填结果摘要到对应 step(同 task 内)。
 *  同 applyBgToolUse,active/pending 双池都处理;无归属 task 返回原 store 引用。 */
export function applyBgToolResult(
  store: BgStore,
  parentToolUseId: string | null | undefined,
  toolUseId: string,
  content: unknown,
  isError: boolean,
): BgStore {
  if (!parentToolUseId) return store
  const inActive = store.active.some(t => t.toolUseId === parentToolUseId)
  const inPending = store.pending.some(t => t.toolUseId === parentToolUseId)
  if (!inActive && !inPending) return store
  const acc = (tasks: BgTaskEntry[]): BgTaskEntry[] => tasks.map(t => {
    if (t.toolUseId !== parentToolUseId) return t
    let matched = false
    const steps = t.steps.map(s => {
      if (matched || s.toolUseId !== toolUseId) return s
      matched = true
      return { ...s, brief: `${s.brief} → ${briefResult(content, isError)}` }
    })
    return { ...t, steps: trimSteps(steps) }
  })
  return {
    active: inActive ? acc(store.active) : store.active,
    pending: inPending ? acc(store.pending) : store.pending,
  }
}

// ── 渲染 ─────────────────────────────────────────────────────────────

const TYPE_ICON: Record<BgTaskType, string> = {
  subagent: '🟢',
  shell: '⚙️',
  monitor: '📡',
  workflow: '🔁',
  unknown: '🔹',
}

const TYPE_LABEL: Record<BgTaskType, string> = {
  subagent: '子 Agent',
  shell: '后台命令',
  monitor: '监控',
  workflow: '工作流',
  unknown: '任务',
}

/** 任务行标题的状态前缀：[图标, 说明]。后台进程的图标与「进行中」同为 ⏳，标题里只写一次。 */
const TASK_STATE_LABEL: Readonly<Record<string, readonly [string, string]>> = {
  running: ['⏳', '正在执行'],
  pending: ['⏳', '等待执行'],
  paused: ['⏸️', '已暂停'],
  completed: ['✅', '完成'],
  failed: ['❌', '失败'],
  killed: ['🛑', '已终止'],
}

/** 子 Agent 停下来等它自己启动的后台工作：没有结束，也没有在执行。 */
const WAITING_STATE_LABEL: readonly [string, string] = ['⏳', '等待自己的后台任务']
/** 子代理与后台进程共用主卡的折叠面板，分开计数。 */
export function backgroundTaskKind(t: BgTaskEntry): AgentCardTaskKind {
  return t.type === 'subagent' ? 'subagent' : 'background'
}

function ownerOf(t: BgTaskEntry): string {
  return t.subagentType ?? t.workflowName ?? TYPE_LABEL[t.type]
}

function displayDescription(t: BgTaskEntry): string {
  // SDK local_bash descriptions contain the full command. Reuse the regular
  // Bash card parser so `# desc:` becomes the one-line title and the command
  // itself never leaks into a plain_text header.
  if (t.type === 'shell') {
    return summarizeToolInput('Bash', { command: t.description }) || '(无描述)'
  }
  return t.description || '(无描述)'
}

function terminalElapsed(t: BgTaskEntry): number {
  if (t.usage?.duration_ms) return t.usage.duration_ms
  if (t.endTime && t.endTime > t.startedAt) return t.endTime - t.startedAt
  return 0
}

/** 标题里的状态+时长标签(折叠时常驻可见)。
 *  活跃态按 liveElapsedMode 显示档位或秒数;终态保留精确耗时。 */
function statusLabel(
  t: BgTaskEntry,
  now: number,
  liveElapsedMode: LiveElapsedMode = 'bucket',
): string {
  const liveLabel = (elapsedMs: number): string =>
    liveElapsed(elapsedMs, liveElapsedMode).label
  switch (t.status) {
    case 'running': return `🟡 运行中 (${liveLabel(now - t.startedAt)})`
    case 'paused': return `⏸️ 已暂停 (${liveLabel(now - t.startedAt)})`
    case 'pending': return `⚪ 等待中`
    case 'completed': return `✅ 用时 ${fmtElapsed(terminalElapsed(t))}`
    case 'failed': return `❌ 失败 ${fmtElapsed(terminalElapsed(t))}`
    case 'killed': return `💀 已终止 ${fmtElapsed(terminalElapsed(t))}`
  }
}

/** header 摘要:N 进行中(· M 已结束)。聊天列表预览(config.summary)用。 */
export function summarizeBackground(tasks: BgTaskEntry[]): string {
  const active = tasks.filter(t => !isBgTerminal(t)).length
  const terminal = tasks.length - active
  if (active > 0) return `${active} 进行中${terminal ? ` · ${terminal} 已结束` : ''}`
  return terminal ? `${terminal} 已结束` : '空'
}

/** 聊天列表预览全文(🧭 前缀 + 计数)。活卡建卡(sendCard)与增量刷新(patchSummary)
 *  共用此函数 —— 否则建卡后 summary 永远停在首任务到达时的"1 进行中",后续任务
 *  增减 / 结算都不再反映到预览。 */
export function backgroundLiveSummary(tasks: BgTaskEntry[]): string {
  return `🧭 子agent · ${summarizeBackground(tasks)}`
}

function renderPanelBody(t: BgTaskEntry): string {
  const kindLabel = agentCardTaskKindName(backgroundTaskKind(t))
  const typeLabel = TYPE_LABEL[t.type]
  const error = t.error ? boundedResultBytes(`⚠ ${t.error}`, TASK_ERROR_PREVIEW_BYTES, sanitizeMarkdownForCardKit, '详情过长，已截断。') : ''
  const body = (resultBytes: number): string => {
    const lines: string[] = [
      `**${kindLabel}${typeLabel !== kindLabel ? ` · ${typeLabel}` : ''}**${ownerOf(t) !== typeLabel ? ` · ${ownerOf(t)}` : ''}${isBgTerminal(t) ? ` · 用时 ${formatDuration(terminalElapsed(t) / 1000)}` : ''}`,
      sanitizeMarkdownForCardKit(t.description || '说明 MISS'),
    ]
    if (error) lines.push(error)
    // 终态摘要(子 agent 最终答复 / Claude task summary)按字节预算完整展示;
    // 任务说明只保留短摘要,最近动作仍然跟在后面。
    if (t.summary) lines.push('', `**${isBgTerminal(t) ? '结果' : '进度'}**`, isBgTerminal(t)
      ? boundedResultBytes(t.summary, resultBytes, sanitizeMarkdownForCardKit)
      : sanitizeMarkdownForCardKit(compactTaskContent(t.summary)))
    if (t.prompt) lines.push('', '**任务说明**', sanitizeMarkdownForCardKit(compactTaskContent(t.prompt)))
    if (t.steps.length) {
      lines.push('', '**最近动作**')
      for (const step of t.steps.slice(-3)) lines.push(`- ${sanitizeMarkdownForCardKit(step.brief)}`)
    } else if (t.lastToolName) {
      lines.push('', `最近动作：${sanitizeMarkdownForCardKit(t.lastToolName)}`)
    }
    return lines.join('\n')
  }
  const resultBytes = Math.max(TASK_MIN_PREVIEW_BYTES, TASK_RESULT_PREVIEW_BYTES - cardJsonBytes(error))
  const content = body(resultBytes)
  const bodyBytes = TASK_PANEL_MAX_BYTES - 1_024
  const over = cardJsonBytes(content) - bodyBytes
  if (over <= 0) return content
  const reduced = body(Math.max(TASK_MIN_PREVIEW_BYTES, resultBytes - over))
  return boundedResultBytes(reduced, bodyBytes, undefined, '任务详情过长，已截断。')
}

function taskDuration(t: BgTaskEntry, now: number): string {
  if (!isBgTerminal(t)) return formatDuration(Math.max(0, Math.floor((now - t.startedAt) / 1000)))
  if (t.usage?.duration_ms) return formatDuration(t.usage.duration_ms / 1000)
  if (t.endTime != null) return formatDuration((t.endTime - t.startedAt) / 1000)
  return t.usage?.duration_ms === 0 ? '0s' : 'MISS'
}

function renderDetailBody(t: BgTaskEntry, now: number): string {
  const kind = backgroundTaskKind(t)
  const terminal = isBgTerminal(t)
  // 类别用图标，具体任务类型（后台命令 / 监控 / 工作流）仍写中文；与类别同名时不再重复。
  const kindLabel = agentCardTaskKindLabel(kind)
  const kindName = agentCardTaskKindName(kind)
  const typeLabel = TYPE_LABEL[t.type]
  const metadata = [
    `**${kindLabel}${typeLabel !== kindName ? ` · ${typeLabel}` : ''}**`,
    ownerOf(t) !== typeLabel ? ownerOf(t) : '',
    t.model ? `模型 ${t.model}` : t.type === 'subagent' ? '模型 MISS' : '',
    t.type === 'subagent' ? `推理强度 ${t.effort || 'MISS'}` : '',
    `${terminal ? '用时' : '已用'} ${taskDuration(t, now)}`,
  ].filter(Boolean).join(' · ')
  // description 会随进度变化。详情优先展示实际任务正文，缺失时仍保留启动时的说明。
  const description = taskText(t.description)
  const title = taskText(t.title) ?? description
  const task = taskText(t.prompt) ?? title ?? '说明 MISS'
  const progress = description && description !== title && description !== task && description !== t.summary
    ? description : undefined
  // 结果与失败原因按卡片 JSON 字节截断，与委派 run 共用预算：原因最多 6000 字节，结果用 20000 的其余部分。
  const error = t.error ? boundedResultBytes(t.error, TASK_ERROR_PREVIEW_BYTES) : ''
  const body = (resultBytes: number): string => {
    const lines = [metadata]
    if (t.usage) {
      const usage = [
        Number.isSafeInteger(t.usage.tool_uses) && t.usage.tool_uses >= 0 ? `工具 ${t.usage.tool_uses} 次` : '',
        Number.isSafeInteger(t.usage.total_tokens) && t.usage.total_tokens >= 0 ? `${t.usage.total_tokens} tokens` : '',
      ].filter(Boolean)
      if (usage.length) lines.push(usage.join(' · '))
    }
    lines.push('', '**任务说明**', compactTaskContent(task))
    if (error) lines.push('', `⚠ ${error}`)
    if (terminal) {
      if (t.summary && t.summary !== t.error) lines.push('', '**结果**', boundedResultBytes(t.summary, resultBytes))
    } else if (progress || t.summary) {
      lines.push('', '**进度**')
      if (progress) lines.push(compactTaskContent(progress))
      if (t.summary) lines.push(compactTaskContent(t.summary))
    }
    if (t.steps.length) {
      lines.push('', '**最近动作**')
      for (const step of t.steps.slice(-3)) lines.push(`- ${sanitizeMarkdownForCardKit(step.brief)}`)
    } else if (t.lastToolName) {
      lines.push('', `最近动作：${sanitizeMarkdownForCardKit(t.lastToolName)}`)
    }
    return lines.join('\n')
  }
  const resultBytes = Math.max(TASK_MIN_PREVIEW_BYTES, TASK_RESULT_PREVIEW_BYTES - cardJsonBytes(error))
  const content = body(resultBytes)
  // 转义、任务说明与最近动作可能超出结果预算，另给独立卡片的标题、预览及结构预留空间。
  const bodyBytes = TASK_PANEL_MAX_BYTES - 1_024
  const over = cardJsonBytes(content) - bodyBytes
  if (over <= 0) return content
  const reduced = body(Math.max(TASK_MIN_PREVIEW_BYTES, resultBytes - over))
  return boundedResultBytes(reduced, bodyBytes, undefined, '任务详情过长，已截断。')
}

function shortLabel(text: string, length: number): string {
  return text.length <= length ? text : `${sliceWholeCharacters(text, length - 1)}…`
}

export function backgroundTaskSummary(t: BgTaskEntry): string {
  const kindLabel = agentCardTaskKindLabel(backgroundTaskKind(t))
  const [stateEmoji, stateText] = t.waiting === true && !isBgTerminal(t)
    ? WAITING_STATE_LABEL
    : TASK_STATE_LABEL[t.status] ?? ['⏳', '运行中']
  // 后台进程的图标就是「进行中」的 ⏳：同一个图标只写一次，避免 `⏳ ⏳正在执行`。
  const status = stateEmoji === kindLabel ? `${kindLabel}${stateText}` : `${stateEmoji} ${kindLabel}${stateText}`
  const description = (t.title || displayDescription(t)).replace(/\s+/g, ' ').trim() || '说明 MISS'
  return `${status} · ${shortLabel(description, 40)}`
}

/** Shared task row: category and state stay visible, with local owner,
 * resumed marker and actual terminal duration. Running rows have no ticking
 * clock. Optional timing parameters remain compatible with older callers. */
export function backgroundTaskPanel(
  t: BgTaskEntry,
  _now: number = Date.now(),
  _liveElapsedMode: LiveElapsedMode = 'bucket',
): object {
  return {
    tag: 'collapsible_panel',
    element_id: BG_ELEMENTS.panel(t.id),
    header: {
      title: {
        tag: 'plain_text',
        content: `${backgroundTaskSummary(t)}${t.subagentType || t.workflowName ? ` · ${ownerOf(t)}` : ''}${t.resumed ? '(续跑)' : ''}${isBgTerminal(t) ? ` · 用时 ${fmtElapsed(terminalElapsed(t))}` : ''}`,
      },
    },
    expanded: false,
    elements: [{ tag: 'markdown', element_id: BG_ELEMENTS.body(t.id), content: renderPanelBody(t) }],
  }
}

function detailButton(text: string, detailId: string): object {
  return {
    tag: 'button', type: 'primary_text', size: 'tiny',
    text: { tag: 'plain_text', content: text },
    behaviors: [{ type: 'callback', value: { kind: 'background_detail', detail_id: detailId } }],
  }
}

const ROW_STATUS: Record<BgTaskStatus, readonly [string, string]> = {
  running: ['执行中', 'blue'],
  pending: ['待执行', 'orange'],
  paused: ['已暂停', 'orange'],
  completed: ['已完成', 'green'],
  failed: ['失败', 'red'],
  killed: ['已终止', 'grey'],
}

/** Keep the task name prominent. The compact status line leaves the time
 * visible even when a narrow client has to wrap a long model name. */
function backgroundTaskRow(task: BgTaskEntry, detailId: string, now: number): object {
  const icon = agentCardTaskKindLabel(backgroundTaskKind(task))
  const title = shortLabel(singleLine(task.title) ?? singleLine(task.description) ?? '说明 MISS', 60)
  const [state, color] = task.waiting && !isBgTerminal(task)
    ? ['等待后台', 'orange'] : ROW_STATUS[task.status] ?? ['运行中', 'blue']
  const model = task.model ? shortLabel(claudeModelDisplayName(task.model), 18)
    : task.type === 'subagent' ? '模型 MISS' : TYPE_LABEL[task.type]
  const settings = task.type === 'subagent' && (task.model || task.effort)
    ? `${model}/${shortLabel(task.effort || 'MISS', 16)}` : model
  const meta = `<font color='${color}'>● ${state}</font><font color='grey'> · ${taskDuration(task, now)} · ${escapeInlineMarkdown(settings)}</font>`
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: '4px',
    columns: [
      {
        tag: 'column', width: 'weighted', weight: 1, vertical_spacing: '2px',
        elements: [
          { tag: 'div', text: { tag: 'plain_text', lines: 2, content: `${icon}  ${title}` } },
          { tag: 'markdown', text_size: 'notation', content: meta },
        ],
      },
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [
        { ...detailButton('详情', detailId), type: 'default', size: 'small' },
      ] },
    ],
  }
}

/** 主卡末尾只放计数与任务摘要。超出主卡容量时，保留总数和查看剩余任务的入口。 */
export function backgroundTasksPanel(
  items: readonly { task: BgTaskEntry, detailId: string }[],
  now: number,
  overflow?: { detailId: string, background: number, subagents: number },
) {
  const subagents = overflow?.subagents ?? items.filter(({ task }) => task.type === 'subagent').length
  const background = overflow?.background ?? items.length - subagents
  const title = `${agentCardTaskKindLabel('background')} 后台进程 ${background} · ${agentCardTaskKindLabel('subagent')} 子代理 ${subagents}`
  const elements = items.map(({ task, detailId }) => backgroundTaskRow(task, detailId, now))
  const remaining = background + subagents - items.length
  if (overflow && remaining > 0) elements.push(detailButton(`查看其余 ${remaining} 项`, overflow.detailId))
  return {
    tag: 'collapsible_panel', element_id: ELEMENTS.backgroundTasks, expanded: false,
    header: { title: { tag: 'plain_text', content: title }, background_color: 'grey-50' },
    border: { color: 'grey-100', corner_radius: '8px' },
    vertical_spacing: '12px', padding: '6px', elements,
  }
}

/** 独立详情卡，随任务状态原地更新，不改主卡。 */
export function backgroundTaskDetailCard(task: BgTaskEntry, now: number) {
  const title = backgroundTaskSummary(task)
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: {
      title: { tag: 'plain_text', content: title },
      template: task.status === 'failed' ? 'red' : task.status === 'completed' ? 'green' : 'blue',
    },
    body: { elements: [{ tag: 'markdown', content: renderDetailBody(task, now) }] },
  }
}

/** 折叠汇总 panel —— 更早的已完成任务收进这里。header 写「📦 另有 N 项已完成
 *  [· ❌ M 失败]」,body 逐条列出(与 backgroundTaskPanel 的 header 同格式:图标
 *  责任人·描述 — 状态耗时),默认折叠。点开才看明细,平时只占一行,治「N 条墓碑
 *  撑满卡」。 */
export function backgroundFoldPanel(
  older: BgTaskEntry[],
  now: number = Date.now(),
  liveElapsedMode: LiveElapsedMode = 'bucket',
): object {
  const fail = older.filter(t => t.status !== 'completed').length
  const header = fail > 0
    ? `📦 另有 ${older.length} 项已完成 · ❌ ${fail} 失败`
    : `📦 另有 ${older.length} 项已完成`
  const lines = older.map((t, i) =>
    `${i + 1}. ${TYPE_ICON[t.type]} ${ownerOf(t)}${t.resumed ? '(续跑)' : ''} · ${displayDescription(t)} — ${statusLabel(t, now, liveElapsedMode)}`,
  )
  return {
    tag: 'collapsible_panel',
    element_id: BG_ELEMENTS.fold,
    header: { title: { tag: 'plain_text', content: header } },
    expanded: false,
    elements: [{ tag: 'markdown', element_id: BG_ELEMENTS.foldBody, content: sanitizeMarkdownForCardKit(lines.length > 0 ? lines.join('\n') : '_(无)_') }],
  }
}

/** 折叠汇总 panel 的变更签名:成员 id 列表。终态任务已冻结(状态/耗时不再变),
 *  成员集合不变即整 panel 内容不变 —— session 据此跳过 replaceElement,避免每个
 *  tick / 每次 progress 风暴都重发同一份折叠明细。 */
export function foldSignature(older: BgTaskEntry[]): string {
  return older.map(t => t.id).join(',')
}

/** 活卡整张 JSON —— 首个后台任务到来时 sendCard 用。streaming 开。
 *  body 顺序:running 独立 panel → 最近终态独立 panel → (更早终态)折叠汇总 panel。
 *  fold 恒为末元素;增量刷新时新独立 panel insert_before 它。 */
export function backgroundLiveCard(
  tasks: BgTaskEntry[],
  now: number = Date.now(),
  liveElapsedMode: LiveElapsedMode = 'bucket',
): object {
  const { recent, older } = splitTerminal(tasks)
  const elements: object[] = []
  for (const t of tasks) {
    if (isBgTerminal(t)) continue
    elements.push(backgroundTaskPanel(t, now, liveElapsedMode))
  }
  for (const t of recent) elements.push(backgroundTaskPanel(t, now, liveElapsedMode))
  if (older.length > 0) elements.push(backgroundFoldPanel(older, now, liveElapsedMode))
  return {
    schema: '2.0',
    config: {
      streaming_mode: true,
      summary: { content: backgroundLiveSummary(tasks) },
    },
    body: { elements },
  }
}

/** 历史沉降卡 —— 用户发新消息且仍有活跃任务时,把旧卡 updateCard 成这个。
 *  只渲染终态任务,streaming 关。留在原地不再跟随。终态同样保留最近 keep 条作
 *  独立 panel、更早的折进 fold —— 沉降时不把已收起的墓碑再铺开。 */
export function backgroundHistoryCard(
  tasks: BgTaskEntry[],
  now: number = Date.now(),
  liveElapsedMode: LiveElapsedMode = 'bucket',
): object {
  const { recent, older } = splitTerminal(tasks)
  const terminalCount = recent.length + older.length
  const elements: object[] = []
  for (const t of recent) elements.push(backgroundTaskPanel(t, now, liveElapsedMode))
  if (older.length > 0) elements.push(backgroundFoldPanel(older, now, liveElapsedMode))
  return {
    schema: '2.0',
    config: {
      streaming_mode: false,
      summary: { content: `🧭 子agent(历史) · ${terminalCount} 已结束` },
    },
    body: { elements },
  }
}

/** 固定标识卡 —— 旧卡撤销时若全部仍在跑(无终态),updateCard 成这个占位。 */
export function backgroundMigratedMarker(): object {
  return {
    schema: '2.0',
    config: {
      streaming_mode: false,
      summary: { content: '↪ 子agent进行中' },
    },
    body: {
      elements: [{
        tag: 'markdown',
        element_id: 'bg_marker',
        content: '↪ 本轮子agent仍在进行，进度已迁至最新卡片',
      }],
    },
  }
}
