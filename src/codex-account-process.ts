import { EventEmitter } from 'node:events'
import type {
  AgentModel,
  AgentProcess,
  AgentReasoningEffort,
  AgentTurnRetry,
  CodexUserTextSettlement,
  UserTextDispatch,
} from './agent-process'
import { isCodexReasoningEffort, type CodexResultMeta } from './codex-process'
import type { ConversationLaunch } from './conversation'
import { bindProcessCodexAccount, codexAccountInUse } from './codex-accounts'
import { codexAccountScheduler, type CodexAccountCandidate, type CodexAccountDecision, type CodexSelectionOptions } from './codex-account-scheduler'
import type { CodexQuotaFailure } from './codex-quota'
import { peekUsage } from './usage'
import { isUsageNetworkFailure } from './usage-cache'

const CONTINUE_TASK = '上一轮因当前账号额度耗尽而中断，现已切换账号。请基于本会话已有记录继续完成用户尚未完成的任务，保留已完成的修改和工具结果。执行有副作用的操作前先确认现状，不要重复已完成的操作。'
const FORWARDED_EVENTS = ['error', 'conversation_materialized', 'conversation_materialization_failed',
  'user_input_consumed', 'input_batch_end', 'sleep_started', 'sleep_ended',
  'token_usage', 'turn_plan_updated', 'plan_delta', 'context_compacted', 'rate_limits_updated',
  'thread_goal_updated', 'thread_goal_cleared', 'assistant_text', 'assistant_block_stop',
  'tool_use', 'tool_result', 'can_use_tool', 'hook_callback', 'model_rerouted', 'bg_task_started', 'bg_task_progress',
  'bg_task_updated', 'bg_task_settled', 'subagent_step', 'raw'] as const

const emptyResult = (): CodexResultMeta => ({ cost_usd: null, cost_delta_usd: null, duration_ms: null,
  num_turns: null, usage: null, subtype: null, is_error: false })
/** `resetsAt` has second precision and the server clock may trail ours. The single confirmation
 * read of an observed reset waits this long past it, so it does not see the window just before it rolls. */
const RESET_CONFIRM_DELAY_MS = 5_000
/** A confirmation read that failed transiently (network or server, not authentication or a real rate limit) is read
 * again after the usage cache's own failure cooldowns and stops at the first success: at most four more reads per reset. */
const RESET_CONFIRM_RETRY_MS = [60_000, 120_000, 240_000, 300_000]

/** 一条排队中的用户文本 + 它在内层 CodexProcess 上的真实交付句柄。
 *  dispatch 的 deliveryId/threadId 读取器与 settlement 都以内层交付为准 ——
 *  Session 的投递身份比对和 result 事件匹配必须看到同一个来源。 */
type AccountQueuedInput = {
  text: string
  files: string[]
  /** 转发前为 null;failover 续跑重投后指向续跑的那一代交付。 */
  inner: Extract<UserTextDispatch, { kind: 'turn_start_pending' }> | null
  settle: (value: CodexUserTextSettlement) => void
}

/** One AgentProcess owner, one native app-server at a time. Model/tools/permissions/host capability
 * stay identical; failover only replaces authentication and resumes the native thread. */
export class CodexAccountProcess extends EventEmitter implements AgentProcess {
  readonly provider = 'codex' as const
  readonly tokenSourceId = 'codex-sub'
  readonly launchKind: 'fresh' | 'resume' | 'fork'
  private inner: AgentProcess | null = null
  private selected: CodexAccountCandidate | null = null
  private revision: string | null = null
  private ready: Promise<void> | null = null
  private recovery: Promise<void> | null = null
  private shutdown: Promise<void> | null = null
  private readonly lifetime = new AbortController()
  private closed = false
  private initialized = false
  private starting = false
  private retryTurn = false
  private retryCount = 0
  private ownRetry: AgentTurnRetry | null = null
  private result: CodexResultMeta | null = null
  /** 选号或换号没有完成时留下的启动参数：旧进程已停（或从未启动），已有的会话已经落盘。下一条消息据此重新选号、
   * 续接原会话；一次额度查询失败不能让之后每条消息都报同一个错。 */
  private relaunch: { launch: ConversationLaunch; preferred?: string | null } | null = null
  /** 已执行的任务没有落盘、无从续接：之后的消息一律拒绝，不能悄悄换成新会话。 */
  private fault: Error | null = null
  private readonly inputs: AccountQueuedInput[] = []
  /** 最近一次真实转发到内层的排队输入;换号续跑时把它的交付身份改绑到
   *  续跑那一代,让原逻辑投递的 result 事件仍能匹配回同一交付。 */
  private followInput: AccountQueuedInput | null = null
  private lastSession: string | null = null
  private readonly backgroundTasks = new Set<string>()
  private resolveQuotaWait!: () => void
  private readonly quotaWait = new Promise<void>(resolve => { this.resolveQuotaWait = resolve })

  constructor(private readonly opts: {
    model: string
    effort?: AgentReasoningEffort
    preferred?: string | null
    launch: ConversationLaunch
    workDir: string
    create: (accountId: string, launch: ConversationLaunch, manual: boolean,
      model?: string, effort?: AgentReasoningEffort) => { process: AgentProcess; sourceRevision: string | null }
    scheduler?: Pick<typeof codexAccountScheduler, 'choose' | 'block' | 'recordUsage'>
    wait?: (ms: number, signal: AbortSignal) => Promise<void>
  }) {
    super()
    this.launchKind = opts.launch.kind
    this.on('error', () => {})
  }

  get sessionId() { return this.inner?.sessionId ?? this.lastSession }
  get lastAssistantUuid() { return this.inner?.lastAssistantUuid ?? null }
  get lastCompletedTurnId() { return this.result || this.ownRetry ? null : this.inner?.lastCompletedTurnId ?? null }
  get lastModel() { return this.inner?.lastModel ?? this.opts.model }
  get lastEffort() { return this.inner?.lastEffort ?? this.opts.effort ?? null }
  get lastThinkingTokens() { return this.inner?.lastThinkingTokens ?? null }
  get lastUsage() { return this.inner?.lastUsage ?? null }
  get lastTotalUsage() { return this.inner?.lastTotalUsage ?? null }
  get lastResult() { return this.result ?? this.inner?.lastResult ?? emptyResult() }
  get lastContextWindow() { return this.inner?.lastContextWindow ?? null }
  get lastContextTokens() { return this.inner?.lastContextTokens ?? null }
  get turnRetry() { return this.ownRetry ?? this.inner?.turnRetry ?? null }
  sourceRevision() { return this.revision }
  /** Only the current native child can be released by stopping this wrapper. */
  canReleaseForLogin(accountId: string): boolean {
    return this.selected?.account.id === accountId && !this.starting && !this.recovery && !this.shutdown
      && !!this.inner?.isAlive() && !codexAccountInUse(accountId, false, this.inner)
  }
  codexAccountSelectionMode(): 'automatic' | 'manual' | null {
    return this.selected ? this.selected.state === 'manual' ? 'manual' : 'automatic' : null
  }
  isAlive() { return !this.closed }
  isConversationResumable() { return this.inner?.isConversationResumable?.() === true }
  conversationMaterializationBarrier() { return this.inner?.conversationMaterializationBarrier?.() ?? null }
  conversationMaterializationFailure() { return this.inner?.conversationMaterializationFailure?.() ?? null }
  initializationPromise() { if (!this.ready) this.sendInitialize(); return this.ready! }
  quotaWaitPromise() { return this.quotaWait }

  sendInitialize(): void {
    if (this.ready) return
    this.relaunch = { launch: this.opts.launch, preferred: this.opts.preferred }
    this.ready = this.launch(this.opts.launch, this.opts.preferred)
    // The exact transaction is still rejected for Session; workers also need a terminal result.
    void this.ready.catch(error => { if (!this.lifetime.signal.aborted) this.fail(error) })
  }

  private scheduler() { return this.opts.scheduler ?? codexAccountScheduler }
  private notice(message: string, delayMs = 0): void {
    this.ownRetry = { reason: 'quota', phase: delayMs ? 'waiting' : 'retrying', attempt: this.retryCount, delayMs, message }
    this.emit('turn_retry', this.ownRetry)
  }
  private async choose(preferred?: string | null, failedAccountId?: string): Promise<CodexAccountDecision & { selected: CodexAccountCandidate }> {
    const options: CodexSelectionOptions = { model: this.opts.model || this.lastModel || '', effort: this.opts.effort ?? this.lastEffort ?? undefined,
      preferred, failedAccountId, preferCachedUsage: true, refreshUsage: true, signal: this.lifetime.signal }
    // Observed reset per account: when to confirm it, and how many transient re-reads that confirmation already used.
    const observedResets = new Map<string, { reset: number; dueAt: number; retries: number }>()
    const checkedResets = new Set<string>()
    while (true) {
      const now = Date.now()
      const due = [...observedResets].filter(([, pending]) => pending.dueAt <= now)
      if (due.length) {
        options.refreshUsage = due.map(([id]) => id)
        for (const [id, pending] of due) {
          checkedResets.add(JSON.stringify([id, pending.reset]))
          observedResets.delete(id)
        }
      }
      const decision = await this.scheduler().choose(options)
      delete options.failedAccountId
      delete options.refreshUsage
      this.lifetime.signal.throwIfAborted()
      if (decision.selected) return { ...decision, selected: decision.selected }
      options.preferCachedUsage = false
      // A confirmation lost to a network blip is read again after the cache's failure cooldown, a bounded number of times.
      for (const [id, pending] of due) {
        const usage = decision.candidates.find(candidate => candidate.account.id === id)?.usage
        if (pending.retries < RESET_CONFIRM_RETRY_MS.length && usage?.state === 'network' && isUsageNetworkFailure(usage.reason ?? '')) {
          observedResets.set(id, { reset: pending.reset, dueAt: Date.now() + RESET_CONFIRM_RETRY_MS[pending.retries]!, retries: pending.retries + 1 })
        }
      }
      for (const candidate of decision.candidates) {
        // Only the per-account rank carries a real observed reset. The decision
        // may synthesize a one-minute wakeup; it never authorizes a cold read.
        const reset = candidate.retryAt
        if (!candidate.duplicateOf && (candidate.state === 'exhausted' || candidate.state === 'waiting')
          && reset !== undefined && Number.isFinite(reset)
          && !checkedResets.has(JSON.stringify([candidate.account.id, reset]))) {
          observedResets.set(candidate.account.id, { reset, dueAt: reset + RESET_CONFIRM_DELAY_MS, retries: 0 })
        }
      }
      const detail = decision.candidates.map(c => `${c.account.name}：${c.reason ?? c.state}`).join('；')
      // The failed confirmation itself is no reason to give up while its re-read is still pending.
      if (decision.retryAt === undefined && ![...observedResets.values()].some(pending => pending.retries > 0)) {
        // A missing or dead login is a finding, not a failed check; its reason says what to send.
        const missing = decision.candidates.some(c => c.state === 'miss' && !c.duplicateOf
          && c.usage?.state !== 'auth_failed' && c.usage?.state !== 'no_credentials')
        const summary = missing ? 'Codex 账号检查失败，无法自动选账号（MISS）'
          : decision.candidates.length ? '没有符合条件的 Codex 账号' : '没有配置 Codex 账号'
        throw new Error(`${summary}${detail ? `；${detail}` : ''}`)
      }
      // Wake for the earliest pending confirmation even after its reset already dropped out of the ranking.
      const confirmAt = Math.min(decision.retryAt === undefined ? Infinity : decision.retryAt + RESET_CONFIRM_DELAY_MS,
        ...[...observedResets.values()].map(pending => pending.dueAt))
      const delay = Math.max(1000, Math.min(60_000, confirmAt - Date.now()))
      this.notice('暂无可用账号 · 自动等待恢复', delay)
      this.resolveQuotaWait()
      await (this.opts.wait ?? waitForQuota)(delay, this.lifetime.signal)
    }
  }

  private async launch(launch: ConversationLaunch, preferred?: string | null, failedAccountId?: string): Promise<void> {
    this.starting = true
    const decision = await this.choose(preferred, failedAccountId)
    this.lifetime.signal.throwIfAborted()
    const previousAccountId = this.selected?.account.id ?? null
    const { process: child, sourceRevision } = this.opts.create(decision.selected.account.id, launch,
      decision.selected.state === 'manual', this.opts.model || this.lastModel || undefined, this.opts.effort ?? this.lastEffort ?? undefined)
    this.inner = child
    this.selected = decision.selected
    this.revision = sourceRevision
    // The native child owns the login exclusion. A logical task waiting for quota owns no auth writer.
    bindProcessCodexAccount(this, decision.selected.account.id, false)
    this.wire(child)
    this.emit('codex_account_changed', { accountId: decision.selected.account.id, previousAccountId,
      diagnostics: decision.candidates.filter(c => c.usage !== null && c.state === 'miss' && !c.duplicateOf)
        .map(c => `${c.account.name}：${c.reason}`) })
    this.lifetime.signal.throwIfAborted()
    child.sendInitialize()
    const initialized = child.initializationPromise?.()
    if (!initialized) throw new Error('Codex 初始化未提供确认事务')
    await initialized
    this.lifetime.signal.throwIfAborted()
    this.lastSession = child.sessionId
    this.starting = false
    this.relaunch = null
    this.ownRetry = null
    if (!this.initialized) {
      this.initialized = true
      this.emit('init', { session_id: child.sessionId })
    }
    // Recovery submits its continuation before accepting queued steering input.
    if (!this.recovery) this.drainInputs()
  }

  private wire(child: AgentProcess): void {
    let activeTurnId: string | null = null
    for (const name of FORWARDED_EVENTS) child.on(name, (...args) => {
      if (this.inner === child && !this.closed) {
        if (name === 'token_usage' && activeTurnId && args[0]?.turnId === activeTurnId
          && args[0]?.threadId === child.sessionId && args[0]?.usage
          && Object.values(args[0].usage).some(value => typeof value === 'number' && Number.isFinite(value) && value > 0)
          && this.selected) {
          this.scheduler().recordUsage(this.selected.account.id, this.lastModel || this.opts.model)
        }
        if (name === 'bg_task_started') this.backgroundTasks.add(args[0].task_id)
        if (name === 'bg_task_settled') this.backgroundTasks.delete(args[0].task_id)
        this.emit(name, ...args)
      }
    })
    child.on('turn_retry', event => { if (this.inner === child && !this.closed) this.emit('turn_retry', event) })
    child.on('turn_started', event => {
      if (this.inner !== child || this.closed) return
      activeTurnId = event.turn_id
      this.result = null
      this.ownRetry = null
      const retry = this.retryTurn || event.retry
      this.retryTurn = false
      this.emit('turn_started', { ...event, ...(retry ? { retry: true } : {}) })
    })
    child.on('result', (result: any) => {
      if (this.inner !== child || this.closed || this.lifetime.signal.aborted) return
      activeTurnId = null
      if (result?.is_error && result.codexQuotaFailure && !this.recovery) {
        this.retryCount++
        // Defer the transaction one microtask so cancellation in a synchronous event listener wins.
        const recovery = Promise.resolve().then(() => this.recover(child, result.codexQuotaFailure))
          .catch(error => { if (!this.lifetime.signal.aborted) this.fail(error) })
          .finally(() => { if (this.recovery === recovery) this.recovery = null })
        this.recovery = recovery
        this.notice(`「${this.selected?.account.name ?? 'MISS'}」额度耗尽 · 正在换号续跑`)
        return
      }
      if (this.recovery) return
      this.retryCount = 0
      this.result = null
      this.emit('result', result)
    })
    child.on('exit', event => {
      if (this.inner !== child || this.closed) return
      if ((this.recovery || this.relaunch || this.shutdown) && event.expected) return
      this.lifetime.abort(new Error('Codex 进程退出'))
      this.closed = true
      this.emit('exit', event)
    })
  }

  private async recover(child: AgentProcess, failure: CodexQuotaFailure): Promise<void> {
    this.lifetime.signal.throwIfAborted()
    if (!this.selected) throw new Error('额度耗尽时未记录运行账号')
    const cached = peekUsage(this.selected.account.id)
    if (cached?.state === 'ok') this.selected = { ...this.selected, usage: cached,
      identity: cached.accountFingerprint ?? this.selected.identity }
    const failedAccountId = this.selected.usage === null ? this.selected.account.id : undefined
    if (this.selected.usage) this.scheduler().block(this.selected, this.lastModel ?? this.opts.model)
    const barrier = child.conversationMaterializationBarrier?.()
    if (barrier) await barrier
    this.lifetime.signal.throwIfAborted()
    const resumable = child.isConversationResumable?.() === true && child.sessionId
    if (failure.accepted && !resumable) throw new Error('额度耗尽后未确认原会话落盘，不能重放已执行的任务')
    if (!failure.accepted && typeof failure.rejectedInput !== 'string') throw new Error('额度耗尽的拒绝响应缺少原始输入')
    const launch: ConversationLaunch = resumable
      ? { kind: 'resume', source: { provider: 'codex', sessionId: child.sessionId!, cwd: this.opts.workDir } }
      : this.opts.launch
    this.relaunch = { launch }
    await child.kill()
    if (child.isAlive()) throw new Error('旧 Codex 进程退出未确认，不能启动下一账号')
    for (const task_id of this.backgroundTasks) this.emit('bg_task_settled', {
      task_id, status: 'failed', summary: '账号额度耗尽，原进程已退出；主任务换号后继续',
    })
    this.backgroundTasks.clear()
    this.lifetime.signal.throwIfAborted()
    await this.launch(launch, undefined, failedAccountId)
    this.lifetime.signal.throwIfAborted()
    this.retryTurn = true
    this.notice(`已切换「${this.selected.account.name}」· 继续原任务`)
    this.lifetime.signal.throwIfAborted()
    const text = failure.accepted ? CONTINUE_TASK : failure.rejectedInput!
    // Release ownership before send: native test transports can emit a terminal event synchronously.
    this.recovery = null
    const continuation: UserTextDispatch | undefined = this.inner!.sendUserText(text)
    // 续跑是一份逻辑投递的重投:把被换号顶掉的交付身份改绑到续跑这一代,
    // 让它的 result 事件仍能匹配回原 Session 投递(否则会被当 stale 丢弃)。
    if (continuation?.kind === 'turn_start_pending' && this.followInput) this.followInput.inner = continuation
    this.drainInputs()
  }

  /** 上次选号或换号没有完成（`relaunch`），下一条消息到了：重新来一次，成功后送入这条消息。 */
  private retryLaunch({ launch, preferred }: NonNullable<typeof this.relaunch>): void {
    const recovery = Promise.resolve().then(async () => {
      const previous = this.inner
      if (previous?.isAlive()) {
        await previous.kill()
        if (previous.isAlive()) throw new Error('旧 Codex 进程退出未确认，不能启动下一账号')
      }
      this.lifetime.signal.throwIfAborted()
      await (this.ready = this.launch(launch, preferred))
      this.lifetime.signal.throwIfAborted()
      this.recovery = null
      this.drainInputs()
    }).catch(error => { if (!this.lifetime.signal.aborted) this.fail(error) })
      .finally(() => { if (this.recovery === recovery) this.recovery = null })
    this.recovery = recovery
    this.notice('重新选择账号')
  }

  private fail(cause: unknown): void {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    if (!this.relaunch) this.fault = error
    this.starting = false
    this.recovery = null
    this.ownRetry = null
    this.rejectQueued(error)
    this.result = { ...emptyResult(), is_error: true, subtype: 'codex_account_failed' }
    this.emit('error', error)
    this.emit('result', { ...this.result, error: error.message, checkpoint: null })
  }
  sendUserText(text: string, files: string[] = []): UserTextDispatch {
    if (this.fault) throw this.fault
    if (this.closed || this.lifetime.signal.aborted) throw new Error('Codex 进程已关闭')
    this.result = null
    let settle!: (value: CodexUserTextSettlement) => void
    const settlement = new Promise<CodexUserTextSettlement>(resolve => { settle = resolve })
    const input: AccountQueuedInput = { text, files: [...files], inner: null, settle }
    const owner = this
    this.inputs.push(input)
    if (!this.ready) this.sendInitialize()
    else if (this.relaunch && !this.starting && !this.recovery) this.retryLaunch(this.relaunch)
    if (!this.starting && !this.recovery) this.drainInputs()
    return {
      kind: 'turn_start_pending',
      provider: 'codex',
      // 交付身份以真实转发到内层进程的那一代为准(未转发时给空串 / 当前会话):
      // Session 在 settlement 之后才开始比对,此刻读到的是内层 CodexProcess
      // 的投递身份 —— 与 result 事件携带的 delivery_id / thread_id 同源。
      get deliveryId() { return input.inner?.deliveryId ?? '' },
      get threadId() { return input.inner ? input.inner.threadId : owner.sessionId },
      settlement,
    }
  }
  async steerUserText(text: string, files: string[] = [], inputId?: string): Promise<boolean> {
    if (this.fault) throw this.fault
    if (this.closed || this.lifetime.signal.aborted) throw new Error('Codex 进程已关闭')
    if (this.starting || this.recovery || this.relaunch || !this.inner) return false
    if (!this.inner.steerUserText) throw new Error('Codex 进程未提供追加输入接口')
    return this.inner.steerUserText(text, files, inputId)
  }
  private drainInputs(): void {
    if (!this.inner || this.starting || this.recovery || this.lifetime.signal.aborted) return
    while (this.inputs.length) {
      const input = this.inputs.shift()!
      const dispatch: UserTextDispatch | undefined = this.inner.sendUserText(input.text, input.files)
      if (dispatch?.kind === 'turn_start_pending') {
        input.inner = dispatch
        this.followInput = input
        void dispatch.settlement.then(
          settlement => input.settle(settlement),
          cause => this.settleRejected(input, cause),
        )
        continue
      }
      if (dispatch?.kind === 'rejected') { this.settleRejected(input, dispatch.error); continue }
      // 无同步点的投递(claude/dsh 形态或测试替身):按已接收就地结算;线程
      // 尚未建立时无法给出 ack 身份,如实拒绝。
      const threadId = this.sessionId
      if (threadId) input.settle({ kind: 'ack', deliveryId: '', threadId, turnId: null })
      else input.settle({ kind: 'rejected', deliveryId: '', threadId: null, error: new Error('Codex 线程未初始化，无法确认投递') })
    }
  }
  /** 转发失败/内层拒绝:把拒绝如实结算给等待方,绝不悬挂 settlement。 */
  private settleRejected(input: AccountQueuedInput, cause: unknown): void {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    input.settle({
      kind: 'rejected',
      deliveryId: input.inner?.deliveryId ?? '',
      threadId: input.inner ? input.inner.threadId : this.sessionId,
      error,
    })
  }
  /** 丢弃全部未转发输入(停机/失败/中断)并逐一结算为拒绝。 */
  private rejectQueued(error: Error): void {
    while (this.inputs.length) {
      const input = this.inputs.shift()!
      input.settle({
        kind: 'rejected',
        deliveryId: input.inner?.deliveryId ?? '',
        threadId: input.inner ? input.inner.threadId : this.sessionId,
        error,
      })
    }
  }
  sendInterrupt(): void {
    this.rejectQueued(new Error('用户已停止'))
    if (!this.recovery && !this.starting) { this.inner?.sendInterrupt(); return }
    this.lifetime.abort(new Error('用户已停止额度恢复'))
    this.ownRetry = null
    this.result = { ...emptyResult(), subtype: 'interrupted' }
    this.emit('result', { ...this.result, checkpoint: null })
    void this.kill().catch(error => this.emit('error', error))
  }
  kill(timeoutMs?: number): Promise<void> {
    if (this.shutdown) return this.shutdown
    this.lifetime.abort(new Error('Codex 已停止'))
    this.rejectQueued(new Error('Codex 已停止'))
    this.ownRetry = null
    this.shutdown = Promise.resolve().then(async () => {
      await this.inner?.kill(timeoutMs)
      if (this.inner?.isAlive()) throw new Error('Codex 退出未确认')
      if (!this.closed) { this.closed = true; this.emit('exit', { code: 0, signal: null, expected: true }) }
    }).catch(error => { this.shutdown = null; throw error })
    return this.shutdown
  }
  private active(): AgentProcess {
    if (!this.inner || this.starting || this.recovery || !this.inner.isAlive()) throw new Error('Codex 正在选择或恢复账号')
    return this.inner
  }
  async listModels(): Promise<AgentModel[]> { await this.initializationPromise(); return this.active().listModels() }
  async injectThreadItems(items: any[]): Promise<void> {
    await this.initializationPromise()
    await this.active().injectThreadItems(items)
  }
  async setModelSettings(model: string, effort: AgentReasoningEffort): Promise<void> {
    if (this.closed || this.lifetime.signal.aborted) throw new Error('Codex 已停止')
    if (!model.trim()) throw new Error('empty model')
    if (!isCodexReasoningEffort(effort)) throw new Error(`invalid reasoning effort: ${String(effort)}`)
    if (this.inner && !this.starting && !this.recovery && this.inner.isAlive()) {
      await this.inner.setModelSettings(model, effort)
    }
  }
  async compactThread() { await this.active().compactThread() }
  async readRateLimits() {
    const child = this.active()
    if (!child.readRateLimits) throw new Error('Codex 额度接口 MISS')
    return child.readRateLimits()
  }
  /** Read-only, so it asks whichever child is actually running, even mid-switch.
   * While waiting for quota, or after the old child stopped, no app-server exists
   * and therefore no background terminal does either. */
  async backgroundProcessCount() {
    const child = this.inner
    if (!child?.isAlive()) return 0
    if (!child.backgroundProcessCount) throw new Error('Codex 后台终端接口 MISS')
    return child.backgroundProcessCount()
  }
  private respondingChild(): AgentProcess {
    if (!this.inner?.isAlive() || this.lifetime.signal.aborted) throw new Error('Codex 请求所属进程已退出')
    return this.inner
  }
  sendPermissionResponse(...args: Parameters<AgentProcess['sendPermissionResponse']>) { this.respondingChild().sendPermissionResponse(...args) }
  sendHookResponse(...args: Parameters<AgentProcess['sendHookResponse']>) { this.respondingChild().sendHookResponse(...args) }
}

function waitForQuota(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort) }
    const abort = () => { cleanup(); reject(signal.reason) }
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}
