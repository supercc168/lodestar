import type { Session } from './session'
import {
  type CodexUsage,
  type ContextCompactedNotification,
  type TokenUsageUpdated,
} from './codex-process'
import type { AgentProcess } from './agent-process'
import { NothingToCompactError } from './agent-process'
import * as feishu from './feishu'
import {
  contextLimitFromAppServer,
  contextTokenRatioLabel,
  contextTokensFromUsage,
  rawContextPercentLabel,
} from './context-window'
import { diagnosticIdLabel, messageOf } from './session-util'

const CONTEXT_USAGE_AFTER_COMPACT_WAIT_MS = 1500

type ManualCompactionWatch = {
  promise: Promise<ContextCompactedNotification>
  cancel(): void
}

type ContextUsageSnapshot = {
  usage: CodexUsage | null
  contextWindow: number | null
  threadId?: string
  turnId?: string
}

type ManualCompactionUsageWatch = {
  waitFor(notice: ContextCompactedNotification, timeoutMs: number): Promise<ContextUsageSnapshot | null>
  cancel(): void
}

function watchManualCompaction(proc: AgentProcess): ManualCompactionWatch {
  let settled = false
  let resolvePromise: (notice: ContextCompactedNotification) => void = () => {}
  let rejectPromise: (e: Error) => void = () => {}
  const threadId = proc.sessionId
  const cleanup = () => {
    proc.off('context_compacted', onCompacted)
    proc.off('exit', onExit)
    proc.off('error', onError)
  }
  const finish = (notice: ContextCompactedNotification) => {
    if (settled) return
    settled = true
    cleanup()
    resolvePromise(notice)
  }
  const fail = (e: Error) => {
    if (settled) return
    settled = true
    cleanup()
    rejectPromise(e)
  }
  const onCompacted = (notice: ContextCompactedNotification) => {
    if (notice.phase === 'start') return
    if (notice.threadId && threadId && notice.threadId !== threadId) return
    finish(notice)
  }
  const onExit = () => fail(new Error(`${proc.provider} process exited before context compaction completed`))
  const onError = (e: unknown) => fail(e instanceof Error ? e : new Error(String(e)))
  // ⚠️ 不再对 Claude 注册 result 兜底("result 到了没 boundary 就是无需压缩"是错的 ——
  // 大上下文压缩极慢时 compact_boundary 会晚于 result 到达,曾被误判成"无需压缩")。
  // 无需压缩的判定收敛到 compactThread 的 "Not enough messages to compact" 固定文案
  // (→ NothingToCompactError),由 runCompactCommand catch 显示 ⓘ。
  const promise = new Promise<ContextCompactedNotification>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
    // 不设 timeout(上游 3b0ee26 终态):大上下文压缩可能 >10min,固定 timeout 误杀。
    // 死等 context_compacted;proc exit/error 兜底 fail(onExit/onError 已注册)。
    // codex 手动压缩随之也无 timeout —— 死等 + proc exit 兜底,上游已接受的取舍。
  })
  // The process can exit while the caller still awaits compactThread(); that failure is
  // reported there, and this watch must not surface as an unhandled rejection, which
  // would shut the daemon down.
  promise.catch(() => {})
  // 大上下文压缩不设固定时限；等待完成通知，进程退出或报错时失败。
  proc.on('context_compacted', onCompacted)
  proc.once('exit', onExit)
  proc.once('error', onError)
  return {
    promise,
    cancel() {
      if (settled) return
      settled = true
      cleanup()
    },
  }
}

function watchManualCompactionUsage(proc: AgentProcess, threadId: string | null): ManualCompactionUsageWatch {
  const snapshots: ContextUsageSnapshot[] = []
  const waiters = new Set<{
    notice: ContextCompactedNotification
    finish: (snapshot: ContextUsageSnapshot | null) => void
  }>()
  const matches = (snapshot: ContextUsageSnapshot, notice: ContextCompactedNotification): boolean => {
    const targetThreadId = notice.threadId ?? threadId
    if (targetThreadId && snapshot.threadId && snapshot.threadId !== targetThreadId) return false
    if (notice.turnId) return snapshot.turnId === notice.turnId
    return true
  }
  const latestMatching = (notice: ContextCompactedNotification): ContextUsageSnapshot | null => {
    for (let i = snapshots.length - 1; i >= 0; i--) {
      const snapshot = snapshots[i]
      if (snapshot && matches(snapshot, notice)) return snapshot
    }
    return null
  }
  const onUsage = (update: TokenUsageUpdated) => {
    if (threadId && update.threadId && update.threadId !== threadId) return
    const snapshot: ContextUsageSnapshot = {
      usage: update.usage,
      contextWindow: update.contextWindow,
      threadId: update.threadId,
      turnId: update.turnId,
    }
    snapshots.push(snapshot)
    for (const waiter of [...waiters]) {
      if (matches(snapshot, waiter.notice)) waiter.finish(snapshot)
    }
  }
  proc.on('token_usage', onUsage)
  return {
    waitFor(notice: ContextCompactedNotification, timeoutMs: number): Promise<ContextUsageSnapshot | null> {
      const existing = latestMatching(notice)
      if (existing) return Promise.resolve(existing)
      return new Promise(resolve => {
        let timer: ReturnType<typeof setTimeout> | null = null
        const waiter = {
          notice,
          finish: (snapshot: ContextUsageSnapshot | null) => {
            if (timer) clearTimeout(timer)
            waiters.delete(waiter)
            resolve(snapshot)
          },
        }
        timer = setTimeout(() => waiter.finish(null), timeoutMs)
        waiters.add(waiter)
      })
    },
    cancel() {
      proc.off('token_usage', onUsage)
      for (const waiter of [...waiters]) waiter.finish(null)
    },
  }
}

function compactContextWindowLabel(snapshot: ContextUsageSnapshot | null): string {
  if (!snapshot) return ' · 🧠 MISS'
  const tokens = contextTokensFromUsage(snapshot.usage)
  if (tokens == null) return ' · 🧠 MISS'
  const limit = contextLimitFromAppServer(snapshot.contextWindow)
  return ` · 🧠 ${rawContextPercentLabel(tokens, limit)} (${contextTokenRatioLabel(tokens, limit)})`
}

export type StandaloneCompactionOutcome = 'compacted' | 'nothing' | 'cancelled' | 'failed' | 'skipped'

interface CompactionCardLabels {
  initial(threadLabel: string): string
  dispatched: string
  waiting: string
  done(doneThread: string, contextLabel: string): string
  failed(reason: string): string
}

function formatByteSize(bytes: number): string {
  const mib = bytes / (1024 * 1024)
  if (mib >= 1) return `${Math.round(mib)} MiB`
  return `${Math.max(1, Math.round(bytes / 1024))} KiB`
}

async function executeStandaloneCompaction(
  s: Session,
  proc: AgentProcess,
  labels: CompactionCardLabels,
): Promise<Exclude<StandaloneCompactionOutcome, 'skipped'>> {
  const threadLabel = proc.sessionId ? diagnosticIdLabel(proc.sessionId) : ''
  const initialStatus = s.withModel(labels.initial(threadLabel))
  // 开状态卡期间到达的 stop、kill、restart、clear 同样在到达时取消这次压缩（cancelCompactionOnArrival 看这个
  // 标记），所以开卡之前就占位；压缩还没发出时取消只记号，开卡回来即以「已取消」收尾、不再发起。
  s.manualContextCompactionPending = true
  s.manualContextCompactionCancelled = false
  let statusCard: Awaited<ReturnType<Session['openStatusCard']>>
  try { statusCard = await s.openStatusCard('compact', initialStatus, 'orange') }
  catch (error) {
    s.manualContextCompactionPending = false
    throw error
  }
  const finishStatus = async (status: string) => {
    if (statusCard) await s.closeStatusCard(statusCard, status)
    else await feishu.sendText(s.chatId, status)
  }
  if (s.manualContextCompactionCancelled) {
    s.manualContextCompactionPending = false
    await finishStatus('🛑 上下文压缩已取消')
    return 'cancelled'
  }
  const watch = watchManualCompaction(proc)
  const usageWatch = watchManualCompactionUsage(proc, proc.sessionId)
  try {
    s.setStatusCard(statusCard, s.withModel(labels.dispatched))
    s.manualContextCompactionDispatched = true
    await proc.compactThread()
    s.setStatusCard(statusCard, s.withModel(labels.waiting))
    const notice = await watch.promise
    // Antigravity 压缩后的 usage_update 报的是压缩这次调用的用量，不是压缩后的上下文；真实占用要等下一轮的读数，
    // 所以完成状态不附 🧠，也没有可等的用量快照。
    const contextLabel = proc.provider === 'agy'
      ? ''
      : compactContextWindowLabel(await usageWatch.waitFor(notice, CONTEXT_USAGE_AFTER_COMPACT_WAIT_MS))
    const doneThread = notice.threadId ? ` thread=${diagnosticIdLabel(notice.threadId)}` : ''
    await finishStatus(s.withModel(labels.done(doneThread, contextLabel)))
    return 'compacted'
  } catch (e) {
    watch.cancel()
    if (e instanceof NothingToCompactError) {
      await finishStatus(s.withModel(`ⓘ ${e.message}`))
      return 'nothing'
    } else if (s.manualContextCompactionCancelled && /cancel|interrupt|abort|exited/i.test(messageOf(e))) {
      // Only an outcome the cancellation produced is shown as cancelled; a backend that
      // ignored the interrupt and then failed for another reason reports that reason.
      await finishStatus('🛑 上下文压缩已取消')
      return 'cancelled'
    } else {
      await finishStatus(labels.failed(messageOf(e)))
      return 'failed'
    }
  } finally {
    usageWatch.cancel()
    s.manualContextCompactionPending = false
    s.manualContextCompactionDispatched = false
  }
}

export async function runCompactCommand(s: Session): Promise<void> {
  s.clearStaleIdleQueueState('compact')
  // 旧进程未确认退出时会话已阻断，普通消息不送，压缩同样不发：等一个已判定停不下来的进程会一直占住本群队列。
  const blocked = s.blockedProcessMessage()
  if (blocked) {
    const message = `❌ ${blocked}。请重试 kill/restart，或等待旧进程退出。`
    const statusCard = await s.openStatusCard('compact', '❌ 会话已阻断', 'red')
    if (statusCard) await s.closeStatusCard(statusCard, message)
    else await feishu.sendText(s.chatId, message)
    return
  }
  // 开卡失败后无卡续写的恢复轮/⏰ 轮（bgResumeCardless）后端仍在跑，同样算正在执行的 turn。
  const noActiveTurn = !s.currentTurn && !s.bgResumeCardless && s.pendingUserMessageCount === 0
    && s.pendingMidTurnMsgs.length === 0 && !s.openingTurn
  if (!s.isRunning() || !s.proc) {
    s.status = 'stopped'
    s.opts.onLifecycleChange?.()
    const statusCard = await s.openStatusCard('compact', '⚪ session 当前未运行', 'grey')
    if (statusCard) {
      await s.closeStatusCard(statusCard, '⚪ 后端未运行，compact 无效')
    } else {
      await feishu.sendText(s.chatId, `⚪ session "${s.sessionName}" 当前未运行,compact 无效;用 \`hi\` 启动或 \`restart\` 恢复上一会话`)
    }
    return
  }
  if (!noActiveTurn) {
    const statusCard = await s.openStatusCard('compact', '⚠️ 当前 turn 正在执行', 'grey')
    if (statusCard) {
      await s.closeStatusCard(statusCard, '⚠️ 先 stop 当前 turn，再 compact')
    } else {
      await feishu.sendText(s.chatId, '⚠️ 当前 turn 正在执行,先 `stop` 后再 `compact`。')
    }
    return
  }
  // 模型设置还在等后端确认（或确认失败）时普通消息不送；压缩同样用这个模型，一并拒绝。
  const settingsBlocked = s.modelSettingsBlockReason()
  if (settingsBlocked) {
    const message = `⚠️ ${settingsBlocked} 本次未压缩。`
    const statusCard = await s.openStatusCard('compact', '⚠️ 模型设置未完成', 'grey')
    if (statusCard) await s.closeStatusCard(statusCard, message)
    else await feishu.sendText(s.chatId, message)
    return
  }
  if (s.manualContextCompactionPending) {
    const statusCard = await s.openStatusCard('compact', '⏳ 上下文压缩已在进行中', 'grey')
    if (statusCard) await s.closeStatusCard(statusCard, '⏳ 上下文压缩已在进行中')
    else await feishu.sendText(s.chatId, '⏳ 上下文压缩已在进行中。')
    return
  }

  await executeStandaloneCompaction(s, s.proc, {
    initial: threadLabel => (threadLabel ? `🧠 压缩上下文 thread=${threadLabel}` : '🧠 压缩上下文…'),
    dispatched: '🧠 发起上下文压缩',
    waiting: '⏳ 等待压缩完成事件',
    done: (doneThread, contextLabel) => `✅ 上下文已压缩${doneThread}${contextLabel}`,
    failed: reason => `❌ 上下文压缩失败: ${reason}`,
  })
}

/**
 * Trigger standalone compaction automatically at an idle turn boundary (e.g.
 * when a bili-routed Codex rollout grows close to bili's 512 MiB string wall).
 * Unlike manual `cm`, any unmet precondition returns `'skipped'` quietly
 * instead of posting a warning card into the chat.
 */
export async function runAutoCompact(
  s: Session,
  opts: { activeBytes: number },
): Promise<StandaloneCompactionOutcome> {
  s.clearStaleIdleQueueState('compact')
  const noActiveTurn = !s.currentTurn && !s.bgResumeCardless && s.pendingUserMessageCount === 0
    && s.pendingMidTurnMsgs.length === 0 && !s.openingTurn
  if (
    s.blockedProcessMessage()
    || !s.isRunning()
    || !s.proc
    || !noActiveTurn
    || s.modelSettingsBlockReason()
    || s.manualContextCompactionPending
  ) {
    return 'skipped'
  }
  const sizeLabel = formatByteSize(opts.activeBytes)
  return executeStandaloneCompaction(s, s.proc, {
    initial: threadLabel => (
      threadLabel
        ? `🧠 会话历史达 ${sizeLabel}，自动压缩上下文 thread=${threadLabel}`
        : `🧠 会话历史达 ${sizeLabel}，自动压缩上下文…`
    ),
    dispatched: `🧠 发起自动上下文压缩（${sizeLabel}）`,
    waiting: '⏳ 等待自动压缩完成事件',
    done: (doneThread, contextLabel) => `✅ 上下文已自动压缩（${sizeLabel}）${doneThread}${contextLabel}`,
    failed: reason => `❌ 自动上下文压缩失败: ${reason}`,
  })
}
