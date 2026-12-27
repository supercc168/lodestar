import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AgentCards, type AgentCardsDeps } from './agent-cards'
import { agentCardsDeps } from './agent-cards-runtime'
import { agentOwnerKey, agentRunOwner, isSilentAgentRun, requireAgentDescription, requireAgentWorkDir, PROJECT_AGENT_INPUT_ERROR } from './agent-run-types'
import * as feishu from './feishu'
import { config } from './config'
import {
  assertAgentIdentityIdAllowed, assertAgentSourceAllowed, claudeSubEffortError, claudeSubNewRunRejection,
  isClaudeSubAgentEffort, isClaudeSubscriptionSourceId, getAgentIdentityCatalog,
  type AgentIdentity, type AgentIdentityCatalog,
} from './agent-identities'
import { AgentWorkerFailure, startAgentWorker, type AgentWorkerHandle } from './agent-runner'
import {
  agentRunLockKeys, claudeSubAgentLimits, claudeSubFullError, findLockCollision, formatLockKey, resolveEvidenceDir,
  type AgentRunLockKey,
} from './agent-admission'
import { selectClaudeAccount } from './claude-account-selection'
import { agentApiUrl } from './agent-runtime'
import { workspaceKey } from './workspace'
import type {
  AgentAnswerRequest,
  AgentFollowUpRequest,
  AgentRunDisplay,
  AgentRunOwner,
  AgentRunRequest,
  AgentRunSnapshot,
  AgentRunStatus,
  AgentStep,
  AgentWorkerResult,
} from './agent-run-types'
import { AGENT_RUNS_DIR, MANAGED_CLAUDE_PLUGIN_DIR } from './paths'
import { writeJsonStateAtomic, writeStateFileAtomic } from './state-store'
import { logError } from './log'
import type { Session } from './session'
import { agentPrincipalContext, type AgentExecutionContext, type AgentPrincipal } from './agent-context'
import type { AgentReasoningEffort } from './agent-process'
import {
  AgentRequestStore,
  type AgentOperatorResolution,
  type AgentProjectBinding,
  type AgentRequestRecord,
  type AgentRequestState,
} from './agent-request-store'

export type { AgentPrincipal } from './agent-context'

const MAX_CACHED_RUN_ARTIFACTS = 512
/** Prompt/output bodies are user content; keep them for a bounded window. */
export const RUN_TEXT_RETENTION_MS = 30 * 24 * 60 * 60_000
export const PRUNED_RUN_TEXT = '[已清理：超过 30 天的运行正文已删除]'
export const PRUNED_ARTIFACT_MANIFEST = 'pruned-artifacts.json'
const RUN_RETENTION_SWEEP_MS = 24 * 60 * 60_000
let prunedRunIds: Set<string> | null = null

function loadPrunedRunIds(dir = AGENT_RUNS_DIR): Set<string> {
  if (dir === AGENT_RUNS_DIR && prunedRunIds) return prunedRunIds
  const ids = new Set<string>()
  // 只有清单不存在才是“没有清理记录”。读不出或格式不符时不能当成空集合缓存，否则下一轮清理会只写入
  // 新登记、覆盖历史记录：抛给调用方，清理本轮跳过并记日志，status 照常报读取错误。
  let value: unknown
  try { value = JSON.parse(readFileSync(join(dir, PRUNED_ARTIFACT_MANIFEST), 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new Error(`${PRUNED_ARTIFACT_MANIFEST} is unreadable: ${messageOf(error)}`, { cause: error })
    }
  }
  if (value !== undefined) {
    const runs = (value as { runs?: unknown } | null)?.runs
    if (!Array.isArray(runs)) throw new Error(`${PRUNED_ARTIFACT_MANIFEST} is invalid: missing runs array`)
    for (const id of runs) if (typeof id === 'string' && id) ids.add(id)
  }
  if (dir === AGENT_RUNS_DIR) prunedRunIds = ids
  return ids
}
const MAX_WORKER_STEPS = 50

interface AgentRunRecord {
  snapshot: AgentRunSnapshot
  context: AgentExecutionContext | null
  handles: Map<string, AgentWorkerHandle>
  capabilityByIdentity: Map<string, string>
  /** One pending and one in-flight progress write per run; see scheduleProgress. */
  progressTimer: ReturnType<typeof setTimeout> | null
  progressWrite: Promise<void> | null
  /** Latest worker whose steps no row write has shown yet. */
  progressWorker: AgentWorkerResult | null
  children: Set<string>
  pendingChildCreations: number
  cancelled: boolean
  cancellationEpoch: number
  finalizing: boolean
  finalized: boolean
  persistedArtifacts: Set<string>
  artifactsUnloaded: boolean
  /** Empty handles after a restart provide no native termination evidence. */
  recovered: boolean
}

type RequestMetadata = { requestId?: string; requestHash?: string }

export interface AgentRequestSnapshot {
  requestId: string
  state: AgentRequestState
  /** Durable association only; null does not prove non-admission while unresolved. */
  runId: string | null
  run?: AgentRunSnapshot
  resolution?: AgentOperatorResolution
}

export interface AgentBindingGuard {
  expectedBinding: string
  /** Exact transport body, retained privately for durable retry conflict detection. */
  requestBody?: unknown
}

/** The action created a run, so a failed response cannot prove non-admission. */
export class AgentRequestUncertainError extends Error {
  constructor(cause: unknown) {
    super(`Agent request may already be admitted; query the same request_id before retrying: ${messageOf(cause)}`, { cause })
    this.name = 'AgentRequestUncertainError'
  }
}

interface CreateRunOptions {
  parentRunId?: string
  parentKind?: 'delegate' | 'follow_up'
  depth: number
  cancellationEpoch: number
  resumeSessionId?: string
  resumedFromRunId?: string
  requestId?: string
  requestHash?: string
}

export interface AgentServiceDeps extends AgentCardsDeps {
  requestStore?: AgentRequestStore
  getCatalog: typeof getAgentIdentityCatalog
  startWorker: typeof startAgentWorker
  sendTextRaw(chatId: string, text: string): Promise<unknown>
  writeArtifact(path: string, value: unknown): void
  writeTextArtifact(path: string, value: string): void
  readTextArtifact(name: string, label: string): string
  loadArtifacts(): AgentRunSnapshot[]
  /** Admission-time Claude subscription account pick (cache-only, synchronous). */
  selectClaudeAccount?: typeof selectClaudeAccount
}

const DEFAULT_DEPS: AgentServiceDeps = {
  ...agentCardsDeps,
  getCatalog: getAgentIdentityCatalog,
  startWorker: startAgentWorker,
  sendTextRaw: feishu.sendTextRaw,
  writeArtifact: writeJsonStateAtomic,
  writeTextArtifact: writeStateFileAtomic,
  readTextArtifact,
  loadArtifacts: loadAgentRunArtifacts,
  selectClaudeAccount,
}

export class AgentService {
  readonly presentation: AgentCards
  private readonly requestStore: AgentRequestStore
  private readonly runs = new Map<string, AgentRunRecord>()
  private readonly capabilities = new Map<string, AgentPrincipal>()
  private readonly cancellationEpochBySession = new Map<string, number>()
  private readonly startingNativeSessions = new Set<string>()
  private claudeActiveSessionsSource?: () => ReadonlyMap<string, number>
  private readonly pendingRunCreations = new Set<Promise<AgentRunSnapshot>>()
  private readonly requests = new Map<string, { hash: string; promise: Promise<AgentRunSnapshot> }>()
  /** Claude subscription slots reserved synchronously at admission, keyed by run + identity; released at finalize. */
  private readonly claudeReservations = new Map<string, { runId: string; accountId: string }>()
  /** Collision locks held by started (or admitted, unblocked) runs; a run tree never collides with itself. */
  private readonly lockHolders = new Map<string, { root: string; keys: AgentRunLockKey[] }>()
  /** FIFO of runs waiting for a collision lock; `start` is set once the run is registered. */
  private readonly lockWaiting: Array<{ runId: string; root: string; keys: AgentRunLockKey[]; start?: () => void }> = []
  private shuttingDown = false
  private retentionSweep: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: AgentServiceDeps = DEFAULT_DEPS) {
    this.presentation = new AgentCards(deps)
    this.requestStore = deps.requestStore ?? (deps === DEFAULT_DEPS ? new AgentRequestStore() : AgentRequestStore.memory())
    this.loadDurableRuns()
    // Prompt/output retention must also advance while the daemon stays up for
    // more than 30 days; boot alone only catches restarts.
    this.retentionSweep = setInterval(() => this.sweepRunText(), RUN_RETENTION_SWEEP_MS)
    this.retentionSweep.unref?.()
  }

  /** 每日清理。磁盘正文删掉后，内存里同一 run 的正文也按「已清理」返回，不能在 30 天后继续从内存回吐明文；
   * 清单先于删除写入，所以删除失败的 run 同样按已清理处理。清单读不出时本轮跳过（上面已记日志）。 */
  private sweepRunText(now = Date.now()): void {
    try { pruneExpiredRunArtifacts(AGENT_RUNS_DIR, now) }
    catch (e) { logError('agent-service: retention sweep failed', e) }
    let pruned: Set<string>
    try { pruned = loadPrunedRunIds() } catch { return }
    for (const run of this.runs.values()) {
      if (!pruned.has(run.snapshot.runId) || !isTerminal(run.snapshot.status)) continue
      markRunTextPruned(run.snapshot)
      run.artifactsUnloaded = false
    }
  }

  rootPrincipal(session: Session): Extract<AgentPrincipal, { kind: 'session' }> {
    return { kind: 'session', session, depth: -1 }
  }

  projectPrincipal(context: AgentExecutionContext): AgentPrincipal {
    if (context.owner.kind !== 'project') throw new Error('project principal requires project ownership')
    return { kind: 'project', context, depth: -1 }
  }

  principalForCapability(capability: string): AgentPrincipal | null {
    return this.capabilities.get(capability) ?? null
  }

  /** 会话取消代次（stop/kill/restart、停机时前进）。`/agents` 请求鉴权时记下，读完请求体或外部探测之后核对：
   * 变了说明期间会话已停止，不能沿用旧身份新建任务或改配置。 */
  cancellationEpochFor(principal: AgentPrincipal): number {
    const owner = principal.kind === 'session'
      ? { kind: 'session' as const, name: principal.session.sessionName, chatId: principal.session.chatId, workDir: principal.session.workDir }
      : principal.context.owner
    return this.currentCancellationEpoch({ owner })
  }

  startRun(principal: AgentPrincipal, request: AgentRunRequest, bindingGuard?: string | AgentBindingGuard): Promise<AgentRunSnapshot> {
    return this.withRequestId(principal, request, 'run', metadata => this.startRunOnce(principal, request, metadata), bindingGuard)
  }

  private async startRunOnce(principal: AgentPrincipal, request: AgentRunRequest, metadata: RequestMetadata): Promise<AgentRunSnapshot> {
    this.assertAcceptingRuns()
    requireAgentDescription(request.description)
    if (request.sessionId !== undefined) {
      if (!request.sessionId.trim()) throw new Error('agent session_id must be a non-empty string')
      if (request.identityIds.length > 1) throw new Error('agent session continuation accepts at most one identity_id')
      const history = this.findSessionHistory(principal, request.sessionId)
      const selected = request.identityIds[0]
        ? this.requireIdentity(principal, request.identityIds[0], history.worker.identityId) : undefined
      return this.resumeRun(principal, request, metadata, history, selected)
    }
    const context = agentPrincipalContext(principal)
    return this.createRun(context, request, {
      ...metadata,
      ...this.delegationParent(principal),
      depth: principal.depth + 1,
      cancellationEpoch: this.currentCancellationEpoch(context),
    })
  }

  followUp(principal: AgentPrincipal, runId: string, request: AgentFollowUpRequest, bindingGuard?: string | AgentBindingGuard): Promise<AgentRunSnapshot> {
    return this.withRequestId(principal, request, `follow-up:${runId}`, metadata => this.followUpOnce(principal, runId, request, metadata), bindingGuard)
  }

  private async followUpOnce(
    principal: AgentPrincipal,
    runId: string,
    request: AgentFollowUpRequest,
    metadata: RequestMetadata,
  ): Promise<AgentRunSnapshot> {
    this.assertAcceptingRuns()
    requireAgentDescription(request.description)
    const source = this.runs.get(runId)
    if (!source) throw new Error(`agent run not found: ${runId}`)
    this.assertResumeProject(principal, source)
    if (!this.withinResumeScope(principal, source)) throw new Error(`agent run not found: ${runId}`)
    const worker = source.snapshot.workers.length === 1 ? source.snapshot.workers[0] : selectWorker(source.snapshot, request.identityId)
    if (source.handles.get(worker.identityId)?.isAlive?.()) {
      throw new Error('Agent process has not stopped; cannot start follow-up yet')
    }
    if (!worker.sessionId) throw new Error(`${worker.identityName} has no resumable native session id`)
    this.findSessionHistory(principal, worker.sessionId)
    const selected = request.identityId ? this.requireIdentity(principal, request.identityId, worker.identityId) : undefined
    return this.resumeRun(principal, {
      ...request, identityIds: request.identityId ? [request.identityId] : [], sessionId: worker.sessionId,
    }, metadata, { run: source, worker }, selected)
  }

  /** resumeIdentityId：续接时原会话所用身份，允许命中 resumeOnly（如旧 claude-sub 非 Opus 会话）。 */
  private requireIdentity(principal: AgentPrincipal, id: string, resumeIdentityId?: string): AgentIdentity {
    assertAgentIdentityIdAllowed(id)
    const identity = findAgentIdentity(
      this.deps.getCatalog(agentPrincipalContext(principal).codexAccountId), id, id === resumeIdentityId)
    assertAgentSourceAllowed(identity.tokenSourceId)
    if (identity.status !== 'ready') throw new Error(`${identity.displayName}: ${identity.reason ?? identity.status}`)
    return identity
  }

  private async resumeRun(
    principal: AgentPrincipal, request: AgentRunRequest, metadata: RequestMetadata,
    history: { run: AgentRunRecord; worker: AgentWorkerResult }, selected?: AgentIdentity,
  ): Promise<AgentRunSnapshot> {
    const context = agentPrincipalContext(principal)
    this.assertResumeProject(principal, history.run)
    if (!selected) {
      assertAgentIdentityIdAllowed(history.worker.identityId)
      assertAgentSourceAllowed(history.worker.tokenSourceId)
    }
    const identity = selected ?? this.requireIdentity(principal, history.worker.identityId, history.worker.identityId)
    if (identity.provider !== history.worker.provider) throw new Error('native session belongs to a different Agent backend')
    const sameOwner = agentOwnerKey(agentRunOwner(history.run.snapshot)) === agentOwnerKey(context.owner)
    if (request.effort !== undefined && isClaudeSubscriptionSourceId(identity.tokenSourceId) && !isClaudeSubAgentEffort(request.effort)) {
      throw new Error(claudeSubEffortError(request.effort))
    }
    // 沿用原档位；若原档位已不在当前身份词表内（如旧 Opus run 用过 high/xhigh），回落到身份默认档。
    const inherited = history.worker.identityId === identity.id ? history.worker.effort : undefined
    const effort = request.effort
      ?? (inherited && identity.supportedEfforts.includes(inherited as AgentReasoningEffort) ? inherited : undefined)
    const workDir = request.workDir ?? history.run.snapshot.workDir
    // 同归属续跑保持链上的展示方式（静默续静默、有卡续有卡）；跨归属续跑不继承，
    // 由 createRun 取调用方归属的默认值：项目调用默认静默，会话委派始终有卡。
    const inheritedDisplay = !sameOwner ? undefined
      : isSilentAgentRun(history.run.snapshot) && context.owner.kind === 'project' ? 'silent' as const : 'card' as const
    const display = request.display ?? inheritedDisplay
    const releaseSession = this.reserveNativeSession({ provider: identity.provider, sessionId: request.sessionId! })
    try {
      return await this.createRun(context, {
        identityIds: [identity.id], description: request.description, prompt: request.prompt, effort, workDir,
        ...(request.evidenceDir ? { evidenceDir: request.evidenceDir } : {}),
        requesterOpenId: request.requesterOpenId ?? (sameOwner ? history.run.snapshot.requesterOpenId : undefined), display,
      }, {
        ...metadata,
        ...(principal.kind === 'worker' ? this.delegationParent(principal)
          : sameOwner ? { parentRunId: history.run.snapshot.runId, parentKind: 'follow_up' as const } : {}),
        depth: principal.depth + 1,
        resumedFromRunId: history.run.snapshot.runId,
        cancellationEpoch: this.currentCancellationEpoch(context),
        resumeSessionId: request.sessionId!,
      })
    } finally {
      releaseSession()
    }
  }

  async answer(
    principal: AgentPrincipal,
    runId: string,
    request: AgentAnswerRequest,
  ): Promise<AgentRunSnapshot> {
    if (agentPrincipalContext(principal).owner.kind === 'project') throw new Error(PROJECT_AGENT_INPUT_ERROR)
    const run = this.requireMutableDescendant(principal, runId)
    const worker = selectWorker(run.snapshot, request.identityId)
    if (worker.status !== 'needs_input' || !worker.pendingInput) {
      throw new Error(`${worker.identityName} is not waiting for input`)
    }
    if (worker.pendingInput.requestId !== request.requestId) {
      throw new Error(`input request mismatch: expected ${worker.pendingInput.requestId}`)
    }
    const handle = run.handles.get(worker.identityId)
    if (!handle) throw new Error('waiting agent process is no longer alive; start a follow-up run')
    handle.answer(request.requestId, request.answers)
    const nextInput = handle.pendingInput()
    worker.status = nextInput ? 'needs_input' : 'running'
    if (nextInput) worker.pendingInput = nextInput
    else delete worker.pendingInput
    delete worker.queuedReason
    this.refreshNonterminalStatus(run)
    this.persistOrLog(run)
    await this.updateWorkerCard(run, worker)
    return this.readSnapshot(run)
  }

  getRun(principal: AgentPrincipal, runId: string): AgentRunSnapshot {
    return this.readSnapshot(this.requireAccessibleRun(principal, runId))
  }

  getProjectBinding(principal: AgentPrincipal): AgentProjectBinding {
    return this.requestStore.getProjectBinding(this.requireProjectOwner(principal))
  }

  assertProjectBinding(principal: AgentPrincipal, expectedBinding: string): AgentProjectBinding {
    return this.requestStore.assertExpectedBinding(this.requireProjectOwner(principal), expectedBinding)
  }

  getRequest(principal: AgentPrincipal, requestId: string, expectedBinding: string): AgentRequestSnapshot {
    const owner = this.requireProjectOwner(principal)
    const record = this.requestStore.lookup(owner, requestId, expectedBinding)
    if (!record) throw new Error(`agent request not found: ${requestId}`)
    return this.requestSnapshot(principal, this.synchronizeRequest(owner, record))
  }

  async cancelRequest(principal: AgentPrincipal, requestId: string, expectedBinding: string): Promise<AgentRequestSnapshot> {
    const owner = this.requireProjectOwner(principal)
    let record = this.requestStore.fenceCancellation(owner, requestId, expectedBinding)
    const key = this.requestPromiseKey(owner, requestId)
    const pending = this.requests.get(key)
    if (pending) await pending.promise.catch(() => {})
    record = this.requestStore.lookup(owner, requestId, expectedBinding) ?? record
    if (record.state === 'cancelled' || record.state === 'resolved' || record.state === 'unknown') {
      return this.requestSnapshot(principal, this.synchronizeRequest(owner, record))
    }
    const run = this.findRequestRun(owner, record)
    if (!run) {
      record = this.requestStore.markCancelled(owner, requestId)
      return this.requestSnapshot(principal, record)
    }
    if (!record.run_id) record = this.requestStore.markAdmitted(owner, requestId, run.snapshot.runId)
    if (isTerminal(run.snapshot.status) && !this.treeHasActiveRun(run)) {
      record = this.synchronizeRequest(owner, record)
      return this.requestSnapshot(principal, record)
    }
    try {
      await this.cancelTree(run, 'cancelled by project request fence')
      record = this.synchronizeRequest(owner, this.requestStore.lookup(owner, requestId, expectedBinding) ?? record)
    } catch {
      record = this.requestStore.markUnknown(owner, requestId, run.snapshot.runId)
    }
    return this.requestSnapshot(principal, record)
  }

  reconcileRequest(
    principal: AgentPrincipal,
    requestId: string,
    expectedBinding: string,
    input: { stopped: true; reason: string },
  ): AgentRequestSnapshot {
    const owner = this.requireProjectOwner(principal)
    return this.requestSnapshot(principal, this.requestStore.reconcile(owner, requestId, expectedBinding, input))
  }

  async cancelRun(principal: AgentPrincipal, runId: string, reason = 'agent run cancelled'): Promise<boolean> {
    const run = this.requireMutableDescendant(principal, runId)
    if (!this.treeHasActiveRun(run)) return false
    await this.cancelTree(run, reason)
    return true
  }

  async cancelSessionRuns(sessionName: string, chatId: string, reason: string): Promise<void> {
    this.bumpCancellationEpoch(sessionName, chatId)
    const roots = [...this.runs.values()].filter(run =>
      agentRunOwner(run.snapshot).kind === 'session'
      && run.snapshot.sessionName === sessionName
      && run.snapshot.chatId === chatId
      && !run.snapshot.parentRunId
      && this.treeHasActiveRun(run))
    const results = await Promise.allSettled(roots.map(run => this.cancelTree(run, reason)))
    throwCancellationFailures(results)
  }

  renameSession(previousName: string, nextName: string, chatId: string): void {
    if (previousName === nextName || !chatId) return
    const oldKey = this.sessionKey(previousName, chatId)
    const newKey = this.sessionKey(nextName, chatId)
    const oldEpoch = this.cancellationEpochBySession.get(oldKey)
    if (oldEpoch !== undefined) {
      const nextEpoch = this.cancellationEpochBySession.get(newKey) ?? 0
      this.cancellationEpochBySession.set(newKey, Math.max(oldEpoch, nextEpoch))
      this.cancellationEpochBySession.delete(oldKey)
    }
    for (const run of this.runs.values()) {
      if (agentRunOwner(run.snapshot).kind !== 'session') continue
      if (run.snapshot.chatId !== chatId || run.snapshot.sessionName !== previousName) continue
      run.snapshot.sessionName = nextName
      if (run.snapshot.owner) run.snapshot.owner = { ...run.snapshot.owner, name: nextName }
      if (run.context?.owner.kind === 'session') {
        run.context = { ...run.context, owner: { ...run.context.owner, name: nextName } }
      }
      try { this.persist(run) }
      catch (error) { logError('agent-service: session rename persist failed', error) }
    }
  }

  async cancelProjectRunFromCard(runId: string, chatId: string, messageId: string, userId: string): Promise<boolean> {
    const run = this.runs.get(runId)
    if (!run || agentRunOwner(run.snapshot).kind !== 'project' || !userId || !messageId
      || run.snapshot.chatId !== chatId || run.snapshot.cardMessageId !== messageId) {
      throw new Error('项目任务卡片无效或不属于当前对话 ID（chat_id）')
    }
    return this.cancelRun(this.projectPrincipal({ owner: agentRunOwner(run.snapshot) }), runId, '用户通过项目任务卡取消')
  }

  private async withRequestId(
    principal: AgentPrincipal, request: AgentRunRequest | AgentFollowUpRequest, operation: string,
    action: (metadata: RequestMetadata) => Promise<AgentRunSnapshot>,
    bindingGuard?: string | AgentBindingGuard,
  ): Promise<AgentRunSnapshot> {
    if ((request.requestId || request.requesterOpenId) && principal.kind !== 'project') {
      throw new Error('request_id and requester_open_id require explicit project mode')
    }
    if (!request.requestId) return action({})
    const owner = this.requireProjectOwner(principal)
    const key = this.requestPromiseKey(owner, request.requestId)
    const normalizedBody = { operation,
      prompt: request.prompt, description: request.description, effort: request.effort, workDir: request.workDir,
      evidenceDir: request.evidenceDir,
      requesterOpenId: request.requesterOpenId, display: request.display,
      identityIds: 'identityIds' in request ? request.identityIds : undefined,
      identityId: 'identityId' in request ? request.identityId : undefined,
      sessionId: 'sessionId' in request ? request.sessionId : undefined,
    }
    const guard = typeof bindingGuard === 'string' ? { expectedBinding: bindingGuard } : bindingGuard
    // The submitted body alone cannot distinguish /runs from follow-up, or
    // two different continuation sources. Keep that operation in the hash.
    const body = guard ? { operation, requestBody: guard.requestBody ?? normalizedBody } : normalizedBody
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex')
    const prepared = this.requestStore.prepareAdmission(owner, request.requestId, guard?.expectedBinding, hash, body)
    if (!prepared.created) {
      const synchronized = this.synchronizeRequest(owner, prepared.record)
      if (synchronized.state === 'cancel_requested' || synchronized.state === 'cancelled') {
        throw new Error('request_id has a durable cancel fence')
      }
      if (synchronized.state === 'unknown') {
        throw new Error('request admission or termination is unknown; explicit reconciliation is required')
      }
      const previous = this.findRequestRun(owner, synchronized)
      if (previous) return this.readSnapshot(previous)
      if (synchronized.state === 'resolved') throw new Error('request_id is already resolved without an admitted run')
    }
    const pending = this.requests.get(key)
    if (pending) {
      if (pending.hash !== hash) throw new Error('request_id is in use with different input')
      return pending.promise
    }
    const promise = Promise.resolve().then(() => action({ requestId: request.requestId, requestHash: hash }))
      .then(snapshot => {
        let record = this.requestStore.markAdmitted(owner, request.requestId!, snapshot.runId)
        record = this.synchronizeRequest(owner, record)
        return snapshot
      }).catch(error => {
        const run = [...this.runs.values()].find(candidate => candidate.snapshot.requestId === request.requestId
          && agentOwnerKey(agentRunOwner(candidate.snapshot)) === agentOwnerKey(owner))
        if (run) {
          // This also catches failures inside the success continuation above.
          // Keep the run/request association even when durable admission fails;
          // the caller must observe this same request, never submit new work.
          try {
            const record = this.requestStore.markAdmitted(owner, request.requestId!, run.snapshot.runId)
            this.synchronizeRequest(owner, record)
          } catch (persistenceError) {
            logError('agent-service: admitted request persistence failed', persistenceError)
          }
          logError('agent-service: request admission outcome uncertain', error)
          throw new AgentRequestUncertainError(error)
        }
        if ((error as { agentCardInitFailure?: boolean })?.agentCardInitFailure) {
          // Agent 未启动的卡片失败不算一次请求：释放编号，重试照常执行。
          this.requestStore.release(owner, request.requestId!)
          throw error
        }
        const current = this.requestStore.lookup(owner, request.requestId!, prepared.binding.binding_id)
        if (current?.state === 'cancel_requested' || current?.state === 'cancelled') {
          this.requestStore.markCancelled(owner, request.requestId!)
        } else {
          this.requestStore.markResolved(owner, request.requestId!)
        }
        throw error
      })
    this.requests.set(key, { hash, promise })
    try { return await promise }
    finally { this.requests.delete(key) }
  }

  async shutdown(reason: string): Promise<void> {
    if (this.retentionSweep) { clearInterval(this.retentionSweep); this.retentionSweep = null }
    // Close admission before the first await, including runs still opening a
    // card that have not entered the durable run registry yet.
    this.shuttingDown = true
    const sessions = new Set([...this.runs.values()].map(run => `${run.snapshot.sessionName}\u0000${run.snapshot.chatId}`))
    for (const key of sessions) {
      const [sessionName, chatId] = key.split('\u0000')
      this.bumpCancellationEpoch(sessionName, chatId)
    }
    const roots = [...this.runs.values()].filter(run => !run.snapshot.parentRunId && this.treeHasActiveRun(run))
    const results = await Promise.allSettled([
      ...roots.map(run => this.cancelTree(run, reason)),
      // A failed creation already rejected to its own caller; it must not abort shutdown.
      ...[...this.pendingRunCreations].map(creation => creation.then(
        () => {},
        error => logError('agent-service: pending run creation failed during shutdown', error),
      )),
    ])
    const remaining = [...this.runs.values()].flatMap(run => [...run.handles.values()])
    const remainingResults = results.some(result => result.status === 'rejected')
      ? [] : await Promise.allSettled(remaining.map(handle => handle.cancel(reason)))
    throwCancellationFailures([...results, ...remainingResults])
    for (const chatId of new Set([...this.runs.values()].map(run => run.snapshot.chatId))) {
      await this.presentation.closeChat(chatId)
    }
  }

  private assertAcceptingRuns(): void {
    if (this.shuttingDown) throw new Error('Agent service is shutting down; cannot start new runs')
  }

  private delegationParent(principal: AgentPrincipal): Pick<CreateRunOptions, 'parentRunId' | 'parentKind'> {
    if (principal.kind !== 'worker') return {}
    const parent = this.requireAccessibleRun(principal, principal.runId)
    if (!parent.capabilityByIdentity.has(principal.identityId)) throw new Error('calling Agent capability is no longer active')
    return { parentRunId: parent.snapshot.runId, parentKind: 'delegate' }
  }

  private createRun(
    context: AgentExecutionContext,
    request: AgentRunRequest,
    options: CreateRunOptions,
  ): Promise<AgentRunSnapshot> {
    const parent = options.parentRunId ? this.runs.get(options.parentRunId) : undefined
    if (parent) parent.pendingChildCreations++
    const creation = this.createRunInternal(context, request, options)
    this.pendingRunCreations.add(creation)
    const settled = () => {
      this.pendingRunCreations.delete(creation)
      if (parent) {
        parent.pendingChildCreations--
        this.synchronizeRunRequests(parent)
      }
    }
    void creation.then(settled, settled)
    return creation
  }

  private async createRunInternal(
    context: AgentExecutionContext,
    request: AgentRunRequest,
    options: CreateRunOptions,
  ): Promise<AgentRunSnapshot> {
    const { owner } = context
    let parent: AgentRunRecord | undefined
    if (options.parentRunId) {
      parent = this.runs.get(options.parentRunId)
      if (!parent) throw new Error(`parent agent run not found: ${options.parentRunId}`)
      this.assertSameOwner(parent, context)
    }
    const ancestorEpochs: Array<[AgentRunRecord, number]> = []
    for (let ancestor = parent; ancestor; ancestor = ancestor.snapshot.parentRunId ? this.runs.get(ancestor.snapshot.parentRunId) : undefined) {
      ancestorEpochs.push([ancestor, ancestor.cancellationEpoch])
    }
    const requestedWorkDir = request.workDir ?? (options.parentKind === 'delegate' ? parent?.snapshot.workDir : undefined)
    const workDir = options.resumeSessionId
      ? resolveAgentResumeWorkDir(owner.workDir, requestedWorkDir)
      : resolveAgentWorkDir(owner.workDir, requestedWorkDir)
    const admittedWorkDir = realpathSync(workDir)
    const codexAccountId = context.codexAccountId
    const catalog = this.deps.getCatalog(codexAccountId)
    const identities = request.identityIds.map(id => {
      assertAgentIdentityIdAllowed(id)
      // resumeRun 已校验续接身份；只有续接原生会话才可命中 resumeOnly。
      const identity = findAgentIdentity(catalog, id, options.resumeSessionId !== undefined)
      assertAgentSourceAllowed(identity.tokenSourceId)
      if (identity.status !== 'ready') throw new Error(`${identity.displayName}: ${identity.reason ?? identity.status}`)
      return identity
    })
    if (options.parentKind === 'delegate' && parent?.snapshot.workers.some(worker => isClaudeSubscriptionSourceId(worker.tokenSourceId))
      && identities.some(identity => isClaudeSubscriptionSourceId(identity.tokenSourceId))) {
      throw new Error('CLAUDE_SUB_NESTED: a Claude subscription worker may not delegate onward through the Claude subscription source; use another identity')
    }
    // No worker would ever report a state, so the run and its card would stay queued forever.
    if (!identities.length) throw new Error('agent run requires at least one identity')
    const evidenceDir = request.evidenceDir ? resolveEvidenceDir(admittedWorkDir, request.evidenceDir) : undefined
    const lockKeys = agentRunLockKeys(admittedWorkDir, evidenceDir)
    const display = resolveRunDisplay(request.display, owner.kind)
    const silent = display === 'silent'
    const workers = identities.map(identity => workerSnapshot(
      identity,
      resolveEffort(identity, request.effort),
      options.resumeSessionId,
    ))
    const runId = `agent_${randomUUID()}`
    const snapshot: AgentRunSnapshot = {
      runId,
      codexAccountId,
      owner: { ...owner },
      sessionName: owner.name,
      chatId: owner.chatId,
      sessionWorkDir: owner.workDir,
      ...(options.requestId ? { requestId: options.requestId, requestHash: options.requestHash } : {}),
      // requester_open_id is request-hash input only; it is never persisted or
      // exposed, so a leaked state file cannot attribute a run to a user.
      workDir,
      prompt: request.prompt,
      description: requireAgentDescription(request.description),
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      ...(options.parentKind ? { parentKind: options.parentKind } : {}),
      ...(options.resumedFromRunId ? { resumedFromRunId: options.resumedFromRunId } : {}),
      ...(silent ? { display: 'silent' as const } : {}),
      depth: options.depth,
      status: 'queued',
      workers,
      createdAt: new Date().toISOString(),
      ...(evidenceDir ? { evidenceDir } : {}),
      lockKeys: lockKeys.map(formatLockKey),
    }
    // Synchronous admission (no await between here and presentation.add):
    // reserve claude-sub slots/accounts and take or queue for the collision lock,
    // so near-simultaneous requests cannot both pass the caps.
    this.reserveClaudeSubSlots(runId, identities, workers)
    const queuedReason = this.admitCollisionLock(runId, parent ? this.lockRootOf(parent) : runId, lockKeys)
    if (queuedReason) for (const worker of workers) worker.queuedReason = queuedReason
    const run: AgentRunRecord = {
      snapshot,
      context,
      handles: new Map(),
      capabilityByIdentity: new Map(),
      progressTimer: null,
      progressWrite: null,
      progressWorker: null,
      children: new Set(),
      pendingChildCreations: 0,
      cancelled: false,
      cancellationEpoch: 0,
      finalizing: false,
      finalized: false,
      persistedArtifacts: new Set(),
      artifactsUnloaded: false,
      recovered: false,
    }
    // Agent 没有启动，不存在重复执行：这条失败记录不占 request_id，调用方用同一编号重试会重新执行。
    const failBeforeStart = async (reason: string): Promise<void> => {
      delete snapshot.requestId
      delete snapshot.requestHash
      for (const worker of workers) {
        worker.status = 'failed'
        worker.error = reason
      }
      // The caller must receive the original error, not a secondary bookkeeping or notice failure.
      await this.finalizeRun(run, 'failed', reason)
        .catch(finalizeError => logError('agent-service: start failure finalization failed', finalizeError))
    }
    if (!silent) {
      try {
        await this.presentation.add(snapshot)
      } catch (error) {
        this.runs.set(runId, run)
        if (options.parentRunId) parent?.children.add(runId)
        const reason = `Agent 卡片初始化失败，Agent 未启动: ${messageOf(error)}`
        await failBeforeStart(reason)
        await this.deps.sendTextRaw(owner.chatId, `❌ ${reason}`)
          .catch(noticeError => logError('agent-service: card init failure notice failed', noticeError))
        // 标记成卡片初始化失败：withRequestId 据此释放请求号，调用方可用同一编号重试。
        const failure = error instanceof Error ? error : new Error(String(error))
        ;(failure as Error & { agentCardInitFailure?: boolean }).agentCardInitFailure = true
        throw failure
      }
    }
    this.runs.set(runId, run)
    if (options.parentRunId) parent?.children.add(runId)
    const invalidated = this.shuttingDown || this.currentCancellationEpoch(context) !== options.cancellationEpoch
      || ancestorEpochs.some(([ancestor, epoch]) => ancestor.cancellationEpoch !== epoch)
      || !!options.requestId && this.requestStore.blocksAdmission(owner, options.requestId)
    if (invalidated) {
      run.cancelled = true
      const reason = '任务已在启动前取消'
      for (const worker of run.snapshot.workers) {
        worker.status = 'cancelled'
        worker.error = reason
        worker.finishedAt = new Date().toISOString()
      }
      this.persistOrLog(run)
      await Promise.all(run.snapshot.workers.map(worker => this.updateWorkerCard(run, worker)))
      await this.finalizeRun(run, 'cancelled', reason)
      return this.readSnapshot(run)
    }
    try { this.persist(run) }
    catch (error) {
      await failBeforeStart(`任务记录保存失败，Agent 未启动: ${messageOf(error)}`)
      if (error && typeof error === 'object') {
        throw Object.assign(error, { agentCardInitFailure: true })
      }
      throw Object.assign(new Error(messageOf(error)), { agentCardInitFailure: true })
    }
    const start = () => {
      for (const identity of identities) {
        const resumeSessionId = options.resumeSessionId
        void this.executeWorker(run, identity, request.prompt, admittedWorkDir, resumeSessionId).catch(error => {
          logError('agent-service: worker crashed', error)
        })
      }
    }
    const waiting = this.lockWaiting.find(entry => entry.runId === runId)
    if (waiting) {
      // Queued behind a collision lock: started FIFO by pumpLockQueue when it frees.
      waiting.start = start
      this.pumpLockQueue()
      return this.readSnapshot(run)
    }
    start()
    return this.readSnapshot(run)
  }

  private lockRootOf(run: AgentRunRecord): string {
    let current = run
    for (let parent = current.snapshot.parentRunId ? this.runs.get(current.snapshot.parentRunId) : undefined; parent;
      parent = current.snapshot.parentRunId ? this.runs.get(current.snapshot.parentRunId) : undefined) current = parent
    return current.snapshot.runId
  }

  private claudeRunsByAccount(): Map<string, number> {
    const counts = new Map<string, number>()
    for (const { accountId } of this.claudeReservations.values()) counts.set(accountId, (counts.get(accountId) ?? 0) + 1)
    return counts
  }

  /** Global cap, then a per-account pick under the Agent thresholds; all or nothing for the run. */
  private reserveClaudeSubSlots(runId: string, identities: AgentIdentity[], workers: AgentWorkerResult[]): void {
    const added: string[] = []
    try {
      identities.forEach((identity, index) => {
        if (!isClaudeSubscriptionSourceId(identity.tokenSourceId)) return
        const limits = claudeSubAgentLimits()
        if (this.claudeReservations.size >= limits.global) {
          throw claudeSubFullError(`global cap ${limits.global} reached (${this.claudeReservations.size} claude-sub Agent runs active or queued)`)
        }
        const runs = this.claudeRunsByAccount()
        const activeSessions = new Map(this.claudeActiveSessions())
        for (const [accountId, count] of runs) activeSessions.set(accountId, (activeSessions.get(accountId) ?? 0) + count)
        const select = this.deps.selectClaudeAccount ?? selectClaudeAccount
        const accountId = select({ model: identity.model, effort: workers[index]!.effort as AgentReasoningEffort,
          activeSessions, agent: { runs, limits } })
        const key = `${runId}\u0000${identity.id}`
        this.claudeReservations.set(key, { runId, accountId })
        added.push(key)
        workers[index]!.claudeAccountId = accountId
      })
    } catch (error) {
      for (const key of added) this.claudeReservations.delete(key)
      throw error
    }
  }

  private lockCollisionReason(root: string, keys: AgentRunLockKey[], checkWaiting: boolean,
    waiting: ReadonlyArray<{ runId: string; root: string; keys: AgentRunLockKey[] }> = this.lockWaiting): string | null {
    for (const [runId, holder] of this.lockHolders) {
      if (holder.root === root) continue
      const hit = findLockCollision(keys, holder.keys)
      if (hit) return `撞车锁排队：${formatLockKey(hit[0])} 与运行中的 ${runId}（${formatLockKey(hit[1])}）冲突，空出后自动开跑`
    }
    if (checkWaiting) for (const entry of waiting) {
      if (entry.root === root) continue
      const hit = findLockCollision(keys, entry.keys)
      if (hit) return `撞车锁排队：排在 ${entry.runId} 之后（${formatLockKey(hit[1])}），先到先跑`
    }
    return null
  }

  /** Take the lock now, or append to the FIFO and return the queued reason. */
  private admitCollisionLock(runId: string, root: string, keys: AgentRunLockKey[]): string | null {
    const treeHolds = [...this.lockHolders.values()].some(holder => holder.root === root)
    const reason = this.lockCollisionReason(root, keys, !treeHolds)
    if (reason) this.lockWaiting.push({ runId, root, keys })
    else this.lockHolders.set(runId, { root, keys })
    return reason
  }

  private pumpLockQueue(): void {
    for (let index = 0; index < this.lockWaiting.length;) {
      const entry = this.lockWaiting[index]!
      if (!entry.start || this.lockCollisionReason(entry.root, entry.keys, true, this.lockWaiting.slice(0, index))) {
        index++
        continue
      }
      this.lockWaiting.splice(index, 1)
      const run = this.runs.get(entry.runId)
      if (!run || run.cancelled || run.finalized || run.finalizing) continue
      this.lockHolders.set(entry.runId, { root: entry.root, keys: entry.keys })
      entry.start()
    }
  }

  /** Release claude-sub reservations and collision locks of a run reaching a terminal state. */
  private releaseRunSlots(runId: string): void {
    for (const [key, reservation] of this.claudeReservations) if (reservation.runId === runId) this.claudeReservations.delete(key)
    this.lockHolders.delete(runId)
    const waiting = this.lockWaiting.findIndex(entry => entry.runId === runId)
    if (waiting >= 0) this.lockWaiting.splice(waiting, 1)
    this.pumpLockQueue()
  }

  private async executeWorker(
    run: AgentRunRecord,
    identity: AgentIdentity,
    prompt: string,
    admittedWorkDir: string,
    resumeSessionId?: string,
  ): Promise<void> {
    const worker = run.snapshot.workers.find(item => item.identityId === identity.id)!
    if (run.cancelled) return
    let capability = ''
    try {
      capability = randomBytes(32).toString('base64url')
      this.capabilities.set(capability, {
        kind: 'worker',
        context: run.context!,
        runId: run.snapshot.runId,
        identityId: identity.id,
        depth: run.snapshot.depth,
      })
      run.capabilityByIdentity.set(identity.id, capability)
      worker.status = 'running'
      worker.startedAt = new Date().toISOString()
      delete worker.queuedReason
      this.refreshNonterminalStatus(run)
      this.persist(run)
      await this.updateWorkerCard(run, worker)
      if (run.cancelled) return
      if (run.snapshot.requestId && this.requestStore.blocksAdmission(agentRunOwner(run.snapshot), run.snapshot.requestId)) return
      this.assertSameOwner(run, run.context!)
      // Card creation and updates may wait while directories are removed or replaced by symlinks.
      const validatedWorkDir = resumeSessionId
        ? resolveAgentResumeWorkDir(run.context!.owner.workDir, run.snapshot.workDir)
        : resolveAgentWorkDir(run.context!.owner.workDir, run.snapshot.workDir)
      if (validatedWorkDir !== run.snapshot.workDir || realpathSync(validatedWorkDir) !== admittedWorkDir) {
        throw new Error('agent work_dir changed before the worker could start')
      }
      const handle = this.deps.startWorker({
        identity,
        codexAccountId: run.snapshot.codexAccountId,
        effort: worker.effort as AgentReasoningEffort,
        workDir: run.snapshot.workDir,
        prompt,
        description: run.snapshot.description,
        resumeSessionId,
        projectBound: run.context!.owner.kind === 'project',
        ...(run.context!.owner.kind === 'session'
          ? { developerInstructions: run.context!.sessionInstructions!(identity.provider) } : {}),
        profile: fullAgentProfile(feishu.projectProfileForDirectory(run.snapshot.workDir)),
        ...(process.env.LODESTAR_DISABLE_SKILL_SYNC === '1' ? {} : { managedSkillPluginPath: MANAGED_CLAUDE_PLUGIN_DIR }),
        ...(identity.provider === 'claude' && isClaudeSubscriptionSourceId(identity.tokenSourceId) && worker.claudeAccountId
          ? { claudeAccountId: worker.claudeAccountId } : {}),
        hostEnv: {
          // 同 session.spawnAgent:全量测试泄漏的残缺 config mock 不含 notify。
          LODESTAR_AGENT_URL: agentApiUrl(config.notify?.bind ?? '127.0.0.1', config.notify?.port ?? 9876),
          LODESTAR_AGENT_CAPABILITY: capability,
          // worker 身份标记(runner 亦写同值兜底);主 Agent 侧由 session.ts 写
          // 'main' —— agent-cli 见这些变量即拒绝 --project 的「伪装外部服务」调用。
          LODESTAR_AGENT_ROLE: 'worker',
        },
        callbacks: {
          onNeedsInput: request => {
            if (run.cancelled) return
            if (run.context!.owner.kind === 'project') throw new Error(PROJECT_AGENT_INPUT_ERROR)
            worker.status = 'needs_input'
            worker.pendingInput = request
            this.refreshNonterminalStatus(run)
            this.persistOrLog(run)
            void this.updateWorkerCard(run, worker)
              .catch(error => logError('agent-service: input request card update failed', error))
          },
          onProgress: step => this.recordStep(run, worker, step),
          onCodexAccount: accountId => {
            if (run.cancelled) return
            worker.codexAccountId = accountId
            this.persistOrLog(run)
          },
          onClaudeAccount: account => {
            worker.claudeAccountId = account.accountId
            worker.claudeAccountName = account.accountName
            worker.claudeAccountQuota = account.quota
            worker.claudeAccountPool = account.pool
            this.persist(run)
          },
          onSession: sessionId => {
            if (worker.sessionId === sessionId) return
            worker.sessionId = sessionId
            this.persistOrLog(run)
          },
        },
      })
      run.handles.set(identity.id, handle)
      const result = await handle.done
      this.dropPendingProgress(run, worker)
      worker.output = result.output
      if (result.finalOutput !== undefined) worker.finalOutput = result.finalOutput
      worker.outputTruncated = result.outputTruncated
      worker.sessionId = result.sessionId
      worker.checkpointId = result.checkpointId
      worker.durationMs = result.durationMs
      worker.usage = result.usage
      worker.finishedAt = new Date().toISOString()
      delete worker.pendingInput
      if (run.cancelled) {
        // A terminal native result may race a durable cancellation request.
        // Preserve the actual late outcome even though the run itself remains
        // cancelled and cannot advance business work.
        worker.status = 'completed'
        this.persist(run)
        return
      }
      worker.status = 'completed'
      this.persistOrLog(run)
      await this.updateWorkerCard(run, worker)
    } catch (error) {
      // D-14:失败或取消都不丢已生成输出(AgentWorkerFailure 携带 output);
      // 取消路径的 status/error 仍由 cancelTree 统一落「停止原因」。
      if (error instanceof AgentWorkerFailure) {
        worker.output = error.output
        if (error.finalOutput !== undefined) worker.finalOutput = error.finalOutput
        worker.outputTruncated = false
        if (error.sessionId) worker.sessionId = error.sessionId
        this.persistOrLog(run)
      }
      if (!run.cancelled) {
        this.dropPendingProgress(run, worker)
        worker.status = 'failed'
        worker.error = messageOf(error)
        worker.finishedAt = new Date().toISOString()
        if (worker.startedAt) worker.durationMs = Date.now() - Date.parse(worker.startedAt)
        delete worker.pendingInput
        this.persistOrLog(run)
        await this.updateWorkerCard(run, worker)
      }
    } finally {
      if (!run.handles.get(identity.id)?.isAlive?.()) {
        run.handles.delete(identity.id)
      }
      if (capability) this.capabilities.delete(capability)
      run.capabilityByIdentity.delete(identity.id)
      this.recomputeRun(run)
      this.synchronizeRunRequests(run)
    }
  }

  /** Live main-Session load per Claude subscription account (the daemon owns Session.all). */
  setClaudeActiveSessionsSource(source: () => ReadonlyMap<string, number>): void {
    this.claudeActiveSessionsSource = source
  }

  private claudeActiveSessions(): ReadonlyMap<string, number> {
    try { return this.claudeActiveSessionsSource?.() ?? new Map() }
    catch (error) {
      // Load counting only spreads the pick; quota ranking still applies without it.
      logError('agent claude active session count failed', error)
      return new Map()
    }
  }

  private recordStep(run: AgentRunRecord, worker: AgentWorkerResult, step: AgentStep): void {
    if (run.cancelled || run.finalizing || run.finalized || isWorkerTerminal(worker.status)) return
    worker.steps.push(step)
    if (worker.steps.length > MAX_WORKER_STEPS) worker.steps.splice(0, worker.steps.length - MAX_WORKER_STEPS)
    this.scheduleProgress(run, worker)
  }

  /** The row is rendered from the whole run, so a write queued for an older step shows
   * nothing a newer one does not. Every worker used to queue its own write per interval;
   * once a write took longer than the interval the queue only grew, and the terminal
   * update and every other message of the chat waited behind it. Now at most one progress
   * write is in flight and one is pending per run. */
  private scheduleProgress(run: AgentRunRecord, worker: AgentWorkerResult): void {
    run.progressWorker = worker
    if (run.progressTimer || run.progressWrite) return
    run.progressTimer = setTimeout(() => {
      run.progressTimer = null
      const pending = run.progressWorker
      run.progressWorker = null
      if (!pending || run.cancelled || run.finalizing || run.finalized) return
      run.progressWrite = this.updateWorkerCard(run, pending, 'progress')
        .catch(error => logError('agent-service: progress card update failed', error))
        .finally(() => {
          run.progressWrite = null
          // Steps recorded during the write are shown by one follow-up write.
          if (run.progressWorker && !run.cancelled && !run.finalizing && !run.finalized) {
            this.scheduleProgress(run, run.progressWorker)
          }
        })
    }, 250)
  }

  /** A worker's own state update shows its steps; its pending progress is redundant. */
  private dropPendingProgress(run: AgentRunRecord, worker: AgentWorkerResult): void {
    if (run.progressWorker === worker) run.progressWorker = null
  }

  private clearProgress(run: AgentRunRecord): void {
    if (run.progressTimer) clearTimeout(run.progressTimer)
    run.progressTimer = null
    run.progressWorker = null
  }

  private refreshNonterminalStatus(run: AgentRunRecord): void {
    if (run.cancelled) return
    if (run.snapshot.workers.some(worker => worker.status === 'needs_input')) run.snapshot.status = 'needs_input'
    else if (run.snapshot.workers.some(worker => worker.status === 'running')) run.snapshot.status = 'running'
    else run.snapshot.status = 'queued'
    delete run.snapshot.finishedAt
  }

  private recomputeRun(run: AgentRunRecord): void {
    if (run.cancelled || run.finalized || run.finalizing) return
    const workers = run.snapshot.workers
    if (workers.some(worker => worker.status === 'needs_input' || worker.status === 'running' || worker.status === 'queued')) {
      this.refreshNonterminalStatus(run)
      this.persistOrLog(run)
      return
    }
    const status: AgentRunStatus = workers.some(worker => worker.status === 'failed') ? 'failed' : 'completed'
    void this.finalizeRun(run, status, status === 'failed' ? '一个或多个 Agent 失败' : undefined).catch(error => {
      run.finalizing = false
      run.finalized = false
      run.snapshot.status = 'failed'
      run.snapshot.error = `Agent terminal persistence failed: ${messageOf(error)}`
      logError('agent-service: terminal finalization failed', error)
      if (isSilentAgentRun(run.snapshot)) return
      void this.deps.sendTextRaw(run.snapshot.chatId, `❌ agent ${run.snapshot.runId} 收尾失败: ${messageOf(error)}`)
        .catch(deliveryError => logError('agent-service: terminal failure delivery failed', deliveryError))
    })
  }

  private async cancelTree(run: AgentRunRecord, reason: string): Promise<void> {
    // Include children whose card creation has not yet joined the durable tree.
    run.cancellationEpoch++
    const activeSelf = (!isTerminal(run.snapshot.status) && !run.cancelled) || run.handles.size > 0
    const failures: PromiseSettledResult<void>[] = []
    if (activeSelf) {
      run.cancelled = true
      this.clearProgress(run)
      for (const capability of run.capabilityByIdentity.values()) this.capabilities.delete(capability)
      run.capabilityByIdentity.clear()
    }
    const visited = new Set<string>()
    while (true) {
      const children = [...run.children]
        .map(childId => this.runs.get(childId))
        .filter((child): child is AgentRunRecord => !!child && !visited.has(child.snapshot.runId) && this.treeHasActiveRun(child))
      if (children.length === 0) break
      for (const child of children) visited.add(child.snapshot.runId)
      const results = await Promise.allSettled(children.map(child => this.cancelTree(child, reason)))
      failures.push(...results)
      if (results.some(result => result.status === 'rejected')) break
    }
    if (!activeSelf) { throwCancellationFailures(failures); return }
    failures.push(...await Promise.allSettled([...run.handles].map(async ([identityId, handle]) => {
      await handle.cancel(reason)
      if (handle.isAlive?.()) throw new Error(`${identityId}: Agent process is still alive after cancellation`)
      run.handles.delete(identityId)
    })))
    // A cancel implementation may resolve its terminal result while returning.
    // Give executeWorker's already-queued continuation a turn to preserve that
    // late outcome before unresolved workers are marked cancelled.
    await Promise.resolve()
    const failure = failures.some(result => result.status === 'rejected') ? cancellationError(failures) : null
    const settledWorkers: AgentWorkerResult[] = []
    for (const worker of run.snapshot.workers) {
      if (!isWorkerTerminal(worker.status)) {
        // 没确认退出的进程留着句柄：再次取消会接着停它，退出之前它的原生会话也不能续接。
        const unstopped = failure !== null && this.mayStillRun(run, worker)
        worker.status = unstopped ? 'failed' : 'cancelled'
        worker.error = unstopped ? failure.message : reason
        worker.finishedAt = new Date().toISOString()
        delete worker.pendingInput
        settledWorkers.push(worker)
      }
    }
    if (failure) {
      // 调用方要收到的是取消失败，不是随后记账的失败。
      await this.finalizeRun(run, 'failed', failure.message)
        .catch(error => logError('agent-service: failed cancellation finalization failed', error))
      if (!isSilentAgentRun(run.snapshot)) {
        await this.deps.sendTextRaw(run.snapshot.chatId, `❌ Agent 取消未完成: ${failure.message}`)
          .catch(deliveryError => logError('agent-service: cancellation failure notice failed', deliveryError))
      }
      throw failure
    }
    await Promise.all(settledWorkers.map(worker => this.updateWorkerCard(run, worker)))
    await this.finalizeRun(run, 'cancelled', reason)
  }

  private async finalizeRun(run: AgentRunRecord, status: AgentRunStatus, error?: string): Promise<void> {
    if (run.finalized || run.finalizing) return
    run.finalizing = true
    this.releaseRunSlots(run.snapshot.runId)
    this.clearProgress(run)
    run.snapshot.status = status
    run.snapshot.finishedAt = new Date().toISOString()
    if (error) run.snapshot.error = error
    if (!isSilentAgentRun(run.snapshot)) {
      try {
        await this.presentation.update(run.snapshot, true)
      } catch (presentationError) {
        this.recordPresentationError(run, `agent card finalization failed: ${messageOf(presentationError)}`)
      }
    }
    run.finalizing = false
    this.persist(run)
    run.finalized = true
    this.synchronizeRunRequests(run)
    this.pruneRunArtifacts()
    if (run.snapshot.presentationErrors?.length) {
      const details = run.snapshot.presentationErrors.map((detail, index) => `${index + 1}. ${detail}`).join('\n')
      const preview = details.length > 3000 ? `${details.slice(0, 3000)}\n…完整错误已保存在任务记录中。` : details
      await this.deps.sendTextRaw(
        run.snapshot.chatId,
        `⚠️ 委派卡片出现更新错误 · ${run.snapshot.description ?? run.snapshot.runId}\n结果已保存，卡片更新期间出现 ${run.snapshot.presentationErrors.length} 个错误：\n${preview}\n任务：${run.snapshot.runId}`,
      ).catch(error => logError('agent-service: warning delivery failed', error))
    }
  }

  private async updateWorkerCard(
    run: AgentRunRecord,
    worker: AgentWorkerResult,
    purpose: 'state' | 'progress' = 'state',
  ): Promise<void> {
    if (run.finalized || isSilentAgentRun(run.snapshot)) return
    const previousMessageId = run.snapshot.cardMessageId
    try {
      await this.presentation.update(run.snapshot, false, purpose === 'progress')
    } catch (error) {
      this.recordPresentationError(run, `agent worker card update failed (${worker.identityName}): ${messageOf(error)}`)
    } finally {
      if (run.snapshot.cardMessageId !== previousMessageId) this.persistOrLog(run)
    }
  }

  private recordPresentationError(run: AgentRunRecord, detail: string): void {
    const errors = run.snapshot.presentationErrors ?? []
    if (!errors.includes(detail)) errors.push(detail)
    run.snapshot.presentationErrors = errors
    logError('agent-service: worker presentation failed', detail)
  }

  private persist(run: AgentRunRecord): void {
    if (!run.snapshot.promptArtifact) run.snapshot.promptArtifact = `${run.snapshot.runId}.prompt.txt`
    this.persistTextArtifact(run, run.snapshot.promptArtifact, run.snapshot.prompt)
    for (const worker of run.snapshot.workers) {
      if (!worker.output) continue
      if (!worker.outputArtifact) {
        const identityHash = createHash('sha256').update(worker.identityId).digest('hex').slice(0, 16)
        worker.outputArtifact = `${run.snapshot.runId}.${identityHash}.output.txt`
      }
      this.persistTextArtifact(run, worker.outputArtifact, worker.output)
      if (worker.finalOutput !== undefined) {
        if (!worker.finalOutputArtifact) {
          const identityHash = createHash('sha256').update(worker.identityId).digest('hex').slice(0, 16)
          worker.finalOutputArtifact = `${run.snapshot.runId}.${identityHash}.final-output.txt`
        }
        this.persistTextArtifact(run, worker.finalOutputArtifact, worker.finalOutput)
      }
    }
    const durable = cloneSnapshot(run.snapshot)
    durable.prompt = ''
    for (const worker of durable.workers) {
      worker.output = ''
      delete worker.finalOutput
    }
    this.deps.writeArtifact(join(AGENT_RUNS_DIR, `${run.snapshot.runId}.json`), durable)
  }

  /** 启动之后的状态没写进磁盘时只记日志：任务和进程的真实状态在内存里，不能因此停在旧状态、变成失败或被中断。
   * 下次状态变化会再写，收尾时仍写不进才由 finalizeRun 的调用方报告。 */
  private persistOrLog(run: AgentRunRecord): void {
    try { this.persist(run) }
    catch (error) { logError('agent-service: run state write failed', error) }
  }

  private persistTextArtifact(run: AgentRunRecord, name: string, value: string): void {
    if (run.persistedArtifacts.has(name)) return
    assertArtifactName(name)
    this.deps.writeTextArtifact(join(AGENT_RUNS_DIR, name), value)
    run.persistedArtifacts.add(name)
  }

  private readSnapshot(run: AgentRunRecord): AgentRunSnapshot {
    const snapshot = cloneSnapshot(run.snapshot)
    if (run.artifactsUnloaded) hydrateSnapshotArtifacts(snapshot, snapshot.runId, this.deps.readTextArtifact)
    return snapshot
  }

  private requireAccessibleRun(principal: AgentPrincipal, runId: string): AgentRunRecord {
    const run = this.runs.get(runId)
    if (!run || !this.canAccess(principal, run)) throw new Error(`agent run not found: ${runId}`)
    this.assertSameOwner(run, agentPrincipalContext(principal))
    if (!run.context) run.context = agentPrincipalContext(principal)
    return run
  }

  private assertResumeProject(principal: AgentPrincipal, run: AgentRunRecord): void {
    const caller = agentPrincipalContext(principal).owner
    const origin = agentRunOwner(run.snapshot)
    if (caller.chatId !== origin.chatId || workspaceKey(caller.workDir) !== workspaceKey(origin.workDir)) {
      throw new Error('agent session belongs to a different project or conversation ID (chat_id); resuming across projects or conversation IDs is not allowed')
    }
  }

  private findSessionHistory(principal: AgentPrincipal, sessionId: string): {
    run: AgentRunRecord; worker: AgentWorkerResult
  } {
    const matches = [...this.runs.values()].flatMap(run => run.snapshot.workers
      .filter(worker => worker.sessionId === sessionId)
      .map(worker => ({ run, worker })))
    if (!matches.length) throw new Error('agent session ownership is unknown; only sessions registered under this project and conversation ID (chat_id) can be resumed')
    for (const { run } of matches) this.assertResumeProject(principal, run)
    // A worker capability may only resume native sessions inside its own run
    // subtree; siblings and ancestors stay invisible.
    const accessible = matches.filter(({ run }) => this.withinResumeScope(principal, run))
    if (!accessible.length) throw new Error('agent session is outside this worker capability')
    if (new Set(accessible.map(({ worker }) => worker.provider)).size > 1) {
      throw new Error('native session id has conflicting backend records; its unique identity cannot be established')
    }
    // Session/project bindings can share a native id within one project and conversation ID (chat_id), without joining cancellation trees.
    const parents = new Set(accessible.flatMap(({ run }) => [run.snapshot.resumedFromRunId, run.snapshot.parentRunId]))
    const latest = accessible.filter(({ run }) => !parents.has(run.snapshot.runId))
      .sort((a, b) => Date.parse(b.run.snapshot.createdAt) - Date.parse(a.run.snapshot.createdAt))[0]
    if (!latest) throw new Error(`agent session history has no latest run: ${sessionId}`)
    return latest
  }

  /** 终态不等于进程已退出：句柄还在、又没有确认退出的，可能仍在写它的原生会话。 */
  private mayStillRun(run: AgentRunRecord, worker: AgentWorkerResult): boolean {
    const handle = run.handles.get(worker.identityId)
    return !!handle && handle.isAlive?.() !== false
  }

  private reserveNativeSession(worker: Pick<AgentWorkerResult, 'provider' | 'sessionId'>): () => void {
    const key = JSON.stringify([worker.provider, worker.sessionId])
    const occupied = [...this.runs.values()].some(run => run.snapshot.workers.some(other =>
      other.provider === worker.provider && other.sessionId === worker.sessionId
      && (!isWorkerTerminal(other.status) || this.mayStillRun(run, other))))
    if (this.startingNativeSessions.has(key) || occupied) {
      throw new Error('agent session is already running or starting; wait for the current turn to finish')
    }
    // Reserve before card creation's first await; queued runs keep the session occupied afterward.
    this.startingNativeSessions.add(key)
    return () => { this.startingNativeSessions.delete(key) }
  }

  private requireMutableDescendant(principal: AgentPrincipal, runId: string): AgentRunRecord {
    const run = this.requireAccessibleRun(principal, runId)
    if (principal.kind === 'worker' && run.snapshot.runId === principal.runId) {
      throw new Error('worker capability cannot mutate its containing run')
    }
    return run
  }

  /** Resume/follow-up may cross session↔project bindings within the same
   * conversation directory (checked by assertResumeProject). A worker
   * capability, however, may only resume native sessions inside its own run
   * subtree; siblings and ancestors stay invisible. */
  private withinResumeScope(principal: AgentPrincipal, target: AgentRunRecord): boolean {
    if (principal.kind !== 'worker') return true
    let current: AgentRunRecord | undefined = target
    while (current) {
      if (current.snapshot.runId === principal.runId) return true
      current = current.snapshot.parentRunId ? this.runs.get(current.snapshot.parentRunId) : undefined
    }
    return false
  }

  private canAccess(principal: AgentPrincipal, target: AgentRunRecord): boolean {
    const owner = agentRunOwner(target.snapshot)
    const caller = agentPrincipalContext(principal).owner
    if (owner.kind !== caller.kind || owner.name !== caller.name || owner.chatId !== caller.chatId) return false
    if (principal.kind !== 'worker') return true
    let current: AgentRunRecord | undefined = target
    while (current) {
      if (current.snapshot.runId === principal.runId) return true
      current = current.snapshot.parentRunId ? this.runs.get(current.snapshot.parentRunId) : undefined
    }
    return false
  }

  private assertSameOwner(run: AgentRunRecord, context: AgentExecutionContext): void {
    if (agentOwnerKey(agentRunOwner(run.snapshot)) !== agentOwnerKey(context.owner)) {
      throw new Error('agent run belongs to a different Session or project')
    }
  }

  private treeHasActiveRun(run: AgentRunRecord): boolean {
    if (run.pendingChildCreations > 0) return true
    if (run.handles.size > 0) return true
    if (!isTerminal(run.snapshot.status)) return true
    for (const childId of run.children) {
      const child = this.runs.get(childId)
      if (child && this.treeHasActiveRun(child)) return true
    }
    return false
  }

  private sessionKey(sessionName: string, chatId: string): string {
    return `${sessionName}\u0000${chatId}`
  }

  private currentCancellationEpoch(context: AgentExecutionContext): number {
    if (context.owner.kind === 'project') return 0
    return this.cancellationEpochBySession.get(this.sessionKey(context.owner.name, context.owner.chatId)) ?? 0
  }

  private bumpCancellationEpoch(sessionName: string, chatId: string): void {
    const key = this.sessionKey(sessionName, chatId)
    this.cancellationEpochBySession.set(key, (this.cancellationEpochBySession.get(key) ?? 0) + 1)
  }

  private loadDurableRuns(): void {
    // 清理失败（删不掉、清单写不进）只影响隐私保留期，不能让 daemon 起不来；下一轮定期清理会重试。
    try { pruneExpiredRunArtifacts() }
    catch (e) { logError('agent-service: retention sweep failed', e) }
    for (const snapshot of this.deps.loadArtifacts()) {
      this.requestStore.importRun(snapshot)
      // Only a run this restart changes needs a new durable record: one that was still
      // active, or one stored before prompts and outputs moved to separate artifacts.
      // Rewriting every finished run is an fsynced write per run of the whole history.
      // A failed cancellation used to leave workers `running` inside a failed run. Their
      // processes are gone with the old daemon, and `running` would hold the session forever.
      const unfinished = snapshot.workers.filter(worker => !isWorkerTerminal(worker.status))
      const changed = !isTerminal(snapshot.status) || unfinished.length > 0
        || !snapshot.promptArtifact || snapshot.workers.some(worker => !!worker.output && !worker.outputArtifact)
      const restarted = 'daemon restarted before this Agent run reached a terminal state'
      if (!isTerminal(snapshot.status)) {
        snapshot.status = 'failed'
        snapshot.error = restarted
        snapshot.finishedAt = new Date().toISOString()
      }
      for (const worker of unfinished) {
        worker.status = 'failed'
        worker.error = restarted
        worker.finishedAt = new Date().toISOString()
        delete worker.pendingInput
      }
      const record: AgentRunRecord = {
        snapshot,
        context: null,
        handles: new Map(),
        capabilityByIdentity: new Map(),
        progressTimer: null,
        progressWrite: null,
        progressWorker: null,
        children: new Set(),
        pendingChildCreations: 0,
        cancelled: snapshot.status === 'cancelled',
        cancellationEpoch: 0,
        finalizing: false,
        finalized: true,
        // 正文在启动时读不出来的 run 照常登记（它是归属与续接索引），按未加载处理：status 重新读取并报错。
        artifactsUnloaded: unreadableAtLoad.has(snapshot),
        recovered: true,
        persistedArtifacts: new Set([
          ...(snapshot.promptArtifact ? [snapshot.promptArtifact] : []),
          ...snapshot.workers.flatMap(worker => [
            ...(worker.outputArtifact ? [worker.outputArtifact] : []),
            ...(worker.finalOutputArtifact ? [worker.finalOutputArtifact] : []),
          ]),
        ]),
      }
      this.runs.set(snapshot.runId, record)
      if (changed) this.persistOrLog(record)
    }
    for (const run of this.runs.values()) {
      if (run.snapshot.parentRunId) this.runs.get(run.snapshot.parentRunId)?.children.add(run.snapshot.runId)
    }
    for (const record of this.requestStore.allRecords()) {
      const owner = { kind: 'project' as const, name: record.project, chatId: record.chat_id, workDir: record.work_dir }
      if (record.state === 'cancelled' || record.state === 'resolved' || record.state === 'unknown') continue
      // A crash can happen after a terminal snapshot but before cleanup or
      // the request fact commits. Neither that snapshot nor absent handles
      // proves that any previously admitted native process has stopped.
      this.requestStore.markUnknown(owner, record.request_id, record.run_id)
    }
    this.pruneRunArtifacts()
  }

  private requireProjectOwner(principal: AgentPrincipal): AgentRunOwner & { kind: 'project' } {
    if (principal.kind !== 'project') throw new Error('project request operations require explicit project mode')
    const owner = agentPrincipalContext(principal).owner
    if (owner.kind !== 'project') throw new Error('project request operations require explicit project mode')
    return { ...owner, kind: 'project' }
  }

  private requestPromiseKey(owner: ReturnType<AgentService['requireProjectOwner']>, requestId: string): string {
    return JSON.stringify([agentOwnerKey(owner), requestId])
  }

  private synchronizeRequest(owner: ReturnType<AgentService['requireProjectOwner']>, record: AgentRequestRecord): AgentRequestRecord {
    if (record.resolution || record.state === 'unknown'
      || record.state === 'resolved' || record.state === 'cancelled') return record
    const run = this.findRequestRun(owner, record)
    if (!run) return record.run_id ? this.requestStore.markUnknown(owner, record.request_id, record.run_id) : record
    if (run.recovered) return this.requestStore.markUnknown(owner, record.request_id, run.snapshot.runId)
    if (!record.run_id) {
      // Both admission and completion may have met the same storage outage.
      // Only this live service's original run can repair the missing link;
      // restored snapshots still take the conservative path above.
      try { record = this.requestStore.markAdmitted(owner, record.request_id, run.snapshot.runId) }
      catch (error) {
        logError('agent-service: request association persistence failed', error)
        return record
      }
    }
    if (!run.finalized || !isTerminal(run.snapshot.status) || this.treeHasActiveRun(run)) return record
    if (run.snapshot.status === 'cancelled') return this.requestStore.markCancelled(owner, record.request_id, run.snapshot.runId)
    return this.requestStore.markResolved(owner, record.request_id, run.snapshot.runId)
  }

  private requestSnapshot(principal: AgentPrincipal, record: AgentRequestRecord): AgentRequestSnapshot {
    const run = this.findRequestRun(this.requireProjectOwner(principal), record)
    return {
      requestId: record.request_id,
      state: record.state,
      runId: record.run_id ?? null,
      ...(run && this.canAccess(principal, run) ? { run: this.readSnapshot(run) } : {}),
      ...(record.resolution ? { resolution: record.resolution } : {}),
    }
  }

  private findRequestRun(owner: AgentRunOwner, record: AgentRequestRecord): AgentRunRecord | undefined {
    return record.run_id ? this.runs.get(record.run_id) : [...this.runs.values()].find(run =>
      run.snapshot.requestId === record.request_id && agentOwnerKey(agentRunOwner(run.snapshot)) === agentOwnerKey(owner))
  }

  private synchronizeRunRequests(run: AgentRunRecord): void {
    // A parent can finish its turn while descendants still run. The last
    // descendant's confirmed cleanup must also persist the parent's fact.
    for (let current: AgentRunRecord | undefined = run; current;
      current = current.snapshot.parentRunId ? this.runs.get(current.snapshot.parentRunId) : undefined) {
      const owner = agentRunOwner(current.snapshot)
      const requestId = current.snapshot.requestId
      if (owner.kind !== 'project' || !requestId || current.recovered || !current.finalized) continue
      try {
        const binding = this.requestStore.getProjectBinding(owner)
        let record = this.requestStore.lookup(owner, requestId, binding.binding_id)
        if (!record) continue
        if (!record.run_id) record = this.requestStore.markAdmitted(owner, requestId, current.snapshot.runId)
        this.synchronizeRequest({ ...owner, kind: 'project' }, record)
      } catch (error) {
        // Keep the completed output and the old unresolved durable fact. A
        // live lookup can retry this write; a restart must remain unknown.
        logError('agent-service: terminal request persistence failed', error)
      }
    }
  }

  private pruneRunArtifacts(): void {
    if (this.runs.size <= MAX_CACHED_RUN_ARTIFACTS) return
    const terminal = [...this.runs.values()]
      .filter(run => !run.artifactsUnloaded && run.finalized && !run.finalizing && isTerminal(run.snapshot.status)
        && run.handles.size === 0)
      .sort((a, b) => Date.parse(a.snapshot.finishedAt ?? a.snapshot.createdAt) - Date.parse(b.snapshot.finishedAt ?? b.snapshot.createdAt))
    // The run map is the continuation index and cancellation tree, not a cache.
    // Keep every record and link. Native text has durable artifacts; translated
    // presentation belongs only to the already-rendered card.
    for (const run of terminal.slice(0, Math.max(0, terminal.length - MAX_CACHED_RUN_ARTIFACTS))) {
      run.snapshot.prompt = ''
      for (const worker of run.snapshot.workers) {
        worker.output = ''
        delete worker.finalOutput
      }
      run.artifactsUnloaded = true
    }
  }
}

function resolveAgentWorkDir(sessionWorkDir: string, requestedWorkDir?: string): string {
  const root = realpathSync(sessionWorkDir)
  const workDir = realpathSync(resolve(sessionWorkDir, requestedWorkDir === undefined ? '.' : requireAgentWorkDir(requestedWorkDir)))
  const fromRoot = relative(root, workDir)
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error('agent work_dir must be the main Agent working directory or one of its subdirectories')
  }
  if (!statSync(workDir).isDirectory()) throw new Error(`agent work_dir is not a directory: ${workDir}`)
  // Native session storage may be keyed by the original (possibly symlinked) project path.
  return fromRoot === '' ? sessionWorkDir : workDir
}

/** Native resumes may change directories within their owning project, preserving native cwd spelling. */
function resolveAgentResumeWorkDir(callerWorkDir: string, requestedWorkDir?: string): string {
  const workDir = requestedWorkDir === undefined ? callerWorkDir : resolve(callerWorkDir, requireAgentWorkDir(requestedWorkDir))
  resolveAgentWorkDir(callerWorkDir, workDir)
  // Keep the spelling used by native persistence, including legacy symlinked cwd paths.
  return workDir
}

function workerSnapshot(
  identity: AgentIdentity,
  effort: AgentReasoningEffort,
  resumeSessionId?: string,
): AgentWorkerResult {
  return {
    identityId: identity.id,
    identityName: identity.displayName,
    tokenSourceId: identity.tokenSourceId,
    provider: identity.provider,
    model: identity.model,
    effort,
    status: 'queued',
    output: '',
    ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
    steps: [],
  }
}

function findAgentIdentity(catalog: AgentIdentityCatalog, id: string, allowResumeOnly: boolean): AgentIdentity {
  const identity = catalog.identities.find(item => item.id === id)
    ?? (allowResumeOnly ? catalog.resumeOnly?.find(item => item.id === id) : undefined)
  if (identity) return identity
  throw new Error(claudeSubNewRunRejection(id) ?? `agent identity not found: ${id}`)
}

/**
 * Project (external) calls stay silent unless a card is explicitly requested;
 * session-owned delegation keeps its card. Silent runs never render, so they
 * cannot be interactive and cannot be cancelled from a card.
 */
function resolveRunDisplay(requested: AgentRunDisplay | undefined, ownerKind: 'session' | 'project'): AgentRunDisplay {
  if (requested === 'silent' && ownerKind !== 'project') {
    throw new Error('silent agent display is only supported for project calls')
  }
  return requested ?? (ownerKind === 'project' ? 'silent' : 'card')
}

function resolveEffort(identity: AgentIdentity, raw: string | undefined): AgentReasoningEffort {
  const effort = raw ?? identity.defaultEffort
  if (!effort) throw new Error(`${identity.displayName} default effort MISS; specify effort explicitly`)
  if (!identity.supportedEfforts.includes(effort as AgentReasoningEffort)) {
    if (isClaudeSubscriptionSourceId(identity.tokenSourceId)) throw new Error(claudeSubEffortError(effort))
    throw new Error(`${identity.displayName} does not support effort ${effort}`)
  }
  return effort as AgentReasoningEffort
}

function selectWorker(snapshot: AgentRunSnapshot, identityId?: string): AgentWorkerResult {
  if (identityId) {
    const worker = snapshot.workers.find(item => item.identityId === identityId)
    if (!worker) throw new Error(`agent identity is not part of run ${snapshot.runId}: ${identityId}`)
    return worker
  }
  if (snapshot.workers.length !== 1) throw new Error('run has multiple Agents; specify identity_id')
  return snapshot.workers[0]
}

function isTerminal(status: AgentRunStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function isWorkerTerminal(status: AgentWorkerResult['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function cloneSnapshot(snapshot: AgentRunSnapshot): AgentRunSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as AgentRunSnapshot
}

/** Snapshots whose prompt/output body could not be read while loading at boot. */
const unreadableAtLoad = new WeakSet<AgentRunSnapshot>()

function loadAgentRunArtifacts(): AgentRunSnapshot[] {
  if (!existsSync(AGENT_RUNS_DIR)) return []
  const snapshots: AgentRunSnapshot[] = []
  for (const name of readdirSync(AGENT_RUNS_DIR).filter(name => name.endsWith('.json') && name !== PRUNED_ARTIFACT_MANIFEST).sort()) {
    const path = join(AGENT_RUNS_DIR, name)
    let value: unknown
    // 快照本身原子写入，损坏或格式不符只可能来自外部改动；它是归属与续接索引，
    // 静默跳过会丢失归属记录，因此仍然报错。
    try { value = JSON.parse(readFileSync(path, 'utf8')) }
    catch (error) { throw new Error(`agent run artifact is unreadable (${path}): ${messageOf(error)}`) }
    if (!isAgentRunSnapshot(value)) throw new Error(`agent run artifact is invalid: ${path}`)
    // 单个正文读不出来不能阻断启动；status 届时重新读取并报告原始错误。
    try { hydrateSnapshotArtifacts(value, path) }
    catch (error) {
      logError('agent-service: run text unreadable at load', error)
      unreadableAtLoad.add(value)
    }
    snapshots.push(value)
  }
  return snapshots
}

function isAgentRunSnapshot(value: unknown): value is AgentRunSnapshot {
  if (!value || typeof value !== 'object') return false
  const run = value as Partial<AgentRunSnapshot>
  return typeof run.runId === 'string'
    && run.runId.startsWith('agent_')
    && typeof run.sessionName === 'string'
    && typeof run.chatId === 'string'
    && typeof run.workDir === 'string'
    && (run.owner === undefined || !!run.owner && ['session', 'project'].includes(run.owner.kind)
      && run.owner.name === run.sessionName && run.owner.chatId === run.chatId
      && typeof run.owner.workDir === 'string' && run.owner.workDir === run.sessionWorkDir)
    && (run.resumedFromRunId === undefined || typeof run.resumedFromRunId === 'string')
    && (run.requestId === undefined || typeof run.requestId === 'string' && typeof run.requestHash === 'string')
    && (run.deliveryMode === undefined || run.deliveryMode === 'chat' || run.deliveryMode === 'drive')
    && (run.display === undefined || run.display === 'silent')
    && (run.sessionWorkDir === undefined || typeof run.sessionWorkDir === 'string')
    && typeof run.prompt === 'string'
    && (run.description === undefined || typeof run.description === 'string')
    && typeof run.depth === 'number'
    && typeof run.status === 'string'
    && Array.isArray(run.workers)
    && typeof run.createdAt === 'string'
}

function cancellationError(results: PromiseSettledResult<void>[]): AggregateError {
  const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  return new AggregateError(failures, `Agent cancellation failed: ${failures.map(messageOf).join('; ')}`)
}

function throwCancellationFailures(results: PromiseSettledResult<void>[]): void {
  if (results.some(result => result.status === 'rejected')) throw cancellationError(results)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fullAgentProfile(profile: ReturnType<typeof feishu.projectProfile>): ReturnType<typeof feishu.projectProfile> {
  return profile
    ? { ...profile, tools: undefined, strictMcp: false, loadProjectMcp: true }
    : { strictMcp: false, loadProjectMcp: true }
}

function hydrateSnapshotArtifacts(
  snapshot: AgentRunSnapshot,
  snapshotPath: string,
  read: AgentServiceDeps['readTextArtifact'] = readTextArtifact,
  now = Date.now(),
): void {
  if (loadPrunedRunIds().has(snapshot.runId)) return markRunTextPruned(snapshot)
  try {
    if (snapshot.promptArtifact) snapshot.prompt = read(snapshot.promptArtifact, `prompt for ${snapshotPath}`)
    for (const worker of snapshot.workers) {
      if (worker.outputArtifact) worker.output = read(worker.outputArtifact, `output for ${snapshotPath}`)
      if (worker.finalOutputArtifact) worker.finalOutput = read(worker.finalOutputArtifact, `final output for ${snapshotPath}`)
    }
  } catch (error) {
    // 旧版清理先删正文、最后才写清单，中途被杀会留下没登记的过期 run：
    // 过期正文缺失即视为已清理；其余读取失败照常报错。
    if (!isMissingFile(error) || !isRunTextExpired(snapshot, now)) throw error
    markRunTextPruned(snapshot)
  }
}

function markRunTextPruned(snapshot: AgentRunSnapshot): void {
  snapshot.prompt = PRUNED_RUN_TEXT
  for (const worker of snapshot.workers) {
    if (worker.outputArtifact) worker.output = PRUNED_RUN_TEXT
  }
}

function isRunTextExpired(snapshot: AgentRunSnapshot, now: number): boolean {
  if (!isTerminal(snapshot.status)) return false
  const finished = Date.parse(snapshot.finishedAt ?? snapshot.createdAt)
  return Number.isFinite(finished) && now - finished >= RUN_TEXT_RETENTION_MS
}

function isMissingFile(error: unknown): boolean {
  const code = (value: unknown) => (value as NodeJS.ErrnoException | undefined)?.code
  return code(error) === 'ENOENT' || code((error as { cause?: unknown } | undefined)?.cause) === 'ENOENT'
}

/** Delete prompt/output bodies of terminal runs older than the retention
 * window, keeping the lifecycle snapshot for status/ownership. Only artifact
 * files are touched; the snapshot is not rewritten on every boot.
 *
 * 先把 run id 写进清单再删正文：中途被杀或删除失败只会留下已登记的正文，
 * 下一轮清理重试删除，不会出现“正文已删、清单没记”的 run。 */
export function pruneExpiredRunArtifacts(dir = AGENT_RUNS_DIR, now = Date.now()): number {
  if (!existsSync(dir)) return 0
  const known = loadPrunedRunIds(dir)
  const expired: string[] = []
  const added = new Set<string>()
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.prompt.txt') && !name.endsWith('.output.txt')) continue
    // Artifact names start with the run id, which never contains a dot.
    const runId = name.slice(0, name.indexOf('.'))
    // 已登记却还在的正文：上一轮删除失败或中途停止，重试。
    if (known.has(runId)) { expired.push(name); continue }
    let snapshot: AgentRunSnapshot
    try { snapshot = JSON.parse(readFileSync(join(dir, `${runId}.json`), 'utf8')) as AgentRunSnapshot }
    catch { continue }
    if (!isAgentRunSnapshot(snapshot) || snapshot.runId !== runId || !isRunTextExpired(snapshot, now)) continue
    expired.push(name)
    added.add(runId)
  }
  if (added.size > 0) {
    const manifest = new Set([...known, ...added])
    writeJsonStateAtomic(join(dir, PRUNED_ARTIFACT_MANIFEST), { version: 1, runs: [...manifest].sort() })
    if (dir === AGENT_RUNS_DIR) prunedRunIds = manifest
  }
  let pruned = 0
  let failure: unknown
  for (const name of expired) {
    try { unlinkSync(join(dir, name)); pruned++ } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') failure ??= error
    }
  }
  if (failure !== undefined) throw failure
  return pruned
}

function readTextArtifact(name: string, label: string): string {
  assertArtifactName(name)
  try { return readFileSync(join(AGENT_RUNS_DIR, name), 'utf8') }
  catch (error) { throw new Error(`${label} is unreadable (${name}): ${messageOf(error)}`, { cause: error }) }
}

function assertArtifactName(name: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`invalid Agent artifact name: ${name}`)
}
