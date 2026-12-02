import { localFetch } from './network'
import { isLoopbackHost } from './network-proxy'
import { requireAgentDescription, PROJECT_AGENT_INPUT_ERROR } from './agent-run-types'
import { readAgentOperatorClient, readAgentProjectClient } from './agent-project-client'
import { HelpRequest, UsageError } from './cli-errors'
import { lodestarVersion } from './version'

interface CliContext {
  baseUrl: string
  capability: string
  project?: string
}

interface PromptArgs {
  requestId?: string
  requesterOpenId?: string
  identityIds: string[]
  identityId: string
  sessionId: string
  workDir: string
  evidenceDir: string
  effort: string
  description: string
  prompt: string
  noWait: boolean
  readStdin: boolean
  json: boolean
  /** Project calls render no card unless this flag is set. */
  card: boolean
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv[0] === '--version' || argv[0] === '-V') {
    process.stdout.write(`${lodestarVersion()}\n`)
    return
  }
  const selected = extractProjectOption(argv)
  argv = selected.argv
  const command = argv.shift() ?? ''
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`)
    return
  }
  // 子命令帮助要在读取会话上下文之前返回，否则 `lodestar agent run --help`
  // 会先因缺少受管上下文而失败。
  if (argv[0] === '--help' || argv[0] === '-h') throw new HelpRequest(usage())
  const context = command === 'requests' ? operatorCliContext(selected.project) : cliContext(selected.project)
  switch (command) {
    case 'identities': {
      const data = await requestJson(context, 'GET', '/agents/identities')
      process.stdout.write(argv.includes('--json') ? `${JSON.stringify(data, null, 2)}\n` : formatIdentities(data))
      return
    }
    case 'run':
      await runCommand(context, argv)
      return
    case 'follow-up':
    case 'followup':
      await followUpCommand(context, argv)
      return
    case 'answer':
      await answerCommand(context, argv)
      return
    case 'requests':
      await requestsCommand(context, argv)
      return
    case 'status': {
      const runId = requiredArg(argv[0], 'status requires run_id')
      const data = await requestJson(context, 'GET', `/agents/runs/${encodeURIComponent(runId)}`)
      printRun(data, argv.includes('--json'))
      if (data.status === 'failed' || data.status === 'cancelled') process.exitCode = 1
      return
    }
    case 'cancel': {
      const runId = requiredArg(argv[0], 'cancel requires run_id')
      const data = await requestJson(context, 'DELETE', `/agents/runs/${encodeURIComponent(runId)}`)
      process.stdout.write(`${JSON.stringify(data)}\n`)
      return
    }
    default:
      throw new UsageError(usage())
  }
}

async function runCommand(context: CliContext, argv: string[]): Promise<void> {
  const parsed = parsePromptArgs(argv, true)
  const prompt = await resolvePrompt(parsed)
  const body = {
    identity_ids: parsed.identityIds,
    description: parsed.description,
    prompt,
    ...(parsed.effort ? { effort: parsed.effort } : {}),
    ...(parsed.sessionId ? { session_id: parsed.sessionId } : {}),
    ...(parsed.workDir ? { work_dir: parsed.workDir } : {}),
    ...(parsed.evidenceDir ? { evidence_dir: parsed.evidenceDir } : {}),
    ...(parsed.requestId ? { request_id: parsed.requestId } : {}),
    ...(parsed.requesterOpenId ? { requester_open_id: parsed.requesterOpenId } : {}),
    ...(parsed.card ? { display: 'card' } : {}),
  }
  const started = await requestJson(context, 'POST', '/agents/runs', body)
  await presentStartedRun(context, started, parsed.noWait, parsed.json)
}

async function followUpCommand(context: CliContext, argv: string[]): Promise<void> {
  const runId = requiredArg(argv.shift(), 'follow-up requires run_id')
  const parsed = parsePromptArgs(argv, false)
  const prompt = await resolvePrompt(parsed)
  const body = {
    description: parsed.description,
    prompt,
    ...(parsed.identityId ? { identity_id: parsed.identityId } : {}),
    ...(parsed.effort ? { effort: parsed.effort } : {}),
    ...(parsed.workDir ? { work_dir: parsed.workDir } : {}),
    ...(parsed.evidenceDir ? { evidence_dir: parsed.evidenceDir } : {}),
    ...(parsed.requestId ? { request_id: parsed.requestId } : {}),
    ...(parsed.requesterOpenId ? { requester_open_id: parsed.requesterOpenId } : {}),
    ...(parsed.card ? { display: 'card' } : {}),
  }
  const started = await requestJson(context, 'POST', `/agents/runs/${encodeURIComponent(runId)}/follow-up`, body)
  await presentStartedRun(context, started, parsed.noWait, parsed.json)
}

async function answerCommand(context: CliContext, argv: string[]): Promise<void> {
  if (context.project) throw new Error(PROJECT_AGENT_INPUT_ERROR)
  const runId = requiredArg(argv.shift(), 'answer requires run_id')
  let identityId = ''
  let requestId = ''
  let readStdinFlag = false
  const answers: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => requiredArg(argv[++i], `${arg} requires a value`)
    switch (arg) {
      case '--identity': case '-i': identityId = next(); break
      case '--request': requestId = next(); break
      case '--answer': {
        const pair = next()
        const split = pair.indexOf('=')
        if (split <= 0) throw new UsageError('--answer must be question-or-id=value')
        answers[pair.slice(0, split)] = pair.slice(split + 1)
        break
      }
      case '--stdin': readStdinFlag = true; break
      case '--help': case '-h': throw new HelpRequest(usage())
      default: throw new UsageError(`unknown answer option: ${arg}`)
    }
  }
  if (readStdinFlag) {
    const raw = (await readStdin()).trim()
    let parsed: unknown
    try { parsed = JSON.parse(raw) }
    catch { throw new UsageError('answer stdin must be a JSON object') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new UsageError('answer stdin must be a JSON object')
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) answers[key] = String(value)
  }
  if (!requestId) throw new UsageError('answer requires --request')
  if (Object.keys(answers).length === 0) throw new UsageError('answer requires --answer or --stdin')
  const run = await requestJson(context, 'POST', `/agents/runs/${encodeURIComponent(runId)}/answer`, {
    request_id: requestId,
    answers,
    ...(identityId ? { identity_id: identityId } : {}),
  })
  await waitAndPrintRun(context, String(run.run_id ?? runId))
}

async function requestsCommand(context: CliContext, argv: string[]): Promise<void> {
  if (!context.project) throw new Error('requests reconcile requires explicit --project mode')
  const action = argv.shift() ?? ''
  if (action !== 'reconcile') throw new Error('requests requires the reconcile subcommand')
  let requestId = ''
  let expectedBinding = ''
  let reason = ''
  let stopped = false
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => requiredArg(argv[++i], `${arg} requires a value`)
    switch (arg) {
      case '--request': requestId = next(); break
      case '--expected-binding': expectedBinding = next(); break
      case '--reason': reason = next(); break
      case '--stopped': stopped = true; break
      case '--json': json = true; break
      default: throw new Error(`unknown requests reconcile option: ${arg}`)
    }
  }
  if (!requestId) throw new Error('requests reconcile requires --request')
  if (!expectedBinding) throw new Error('requests reconcile requires --expected-binding')
  if (!stopped) throw new Error('requests reconcile requires --stopped')
  if (!reason) throw new Error('requests reconcile requires --reason')
  const result = await requestJson(context, 'POST', `/agents/requests/${encodeURIComponent(requestId)}/reconcile`, {
    expected_binding: expectedBinding,
    stopped: true,
    reason,
  })
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${JSON.stringify(result)}\n`)
}

export function parsePromptArgs(argv: string[], identitiesRequired: boolean): PromptArgs {
  const out: PromptArgs = {
    identityIds: [], identityId: '', sessionId: '', workDir: '', evidenceDir: '', effort: '', description: '', prompt: '',
    noWait: false, readStdin: false, json: false, card: false,
  }
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => requiredArg(argv[++i], `${arg} requires a value`)
    // `--` 之后的全部内容按位置参数处理，供正文以 `-` 开头时透传。
    if (arg === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    switch (arg) {
      case '--identity': case '-i':
        if (identitiesRequired) out.identityIds.push(next())
        else out.identityId = next()
        break
      case '--effort': out.effort = next(); break
      case '--request-id':
        if (out.requestId) throw new UsageError('--request-id may only be specified once')
        out.requestId = next(); break
      case '--requester':
        if (out.requesterOpenId) throw new UsageError('--requester may only be specified once')
        out.requesterOpenId = next(); break
      case '--description': out.description = next(); break
      case '--workdir':
        if (out.workDir) throw new UsageError('--workdir may only be specified once')
        next(); out.workDir = argv[i]!; break
      case '--evidence-dir':
        if (out.evidenceDir) throw new Error('--evidence-dir may only be specified once')
        next(); out.evidenceDir = argv[i]!; break
      case '--session':
        if (!identitiesRequired) throw new UsageError('--session is only supported by run; follow-up accepts a run_id')
        if (out.sessionId) throw new UsageError('--session may only be specified once')
        out.sessionId = next()
        break
      case '--prompt': next(); out.prompt = argv[i]!; break
      case '--stdin': out.readStdin = true; break
      case '--no-wait': out.noWait = true; break
      case '--card': out.card = true; break
      case '--json': out.json = true; break
      case '--help': case '-h': throw new HelpRequest(usage())
      default:
        if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`)
        positional.push(arg)
    }
  }
  out.identityIds = [...new Set(out.identityIds)]
  if (out.sessionId && out.identityIds.length > 1) throw new UsageError('--session accepts at most one --identity')
  if (identitiesRequired && !out.sessionId && out.identityIds.length === 0) throw new UsageError('run requires at least one --identity')
  try {
    out.description = requireAgentDescription(out.description)
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
  if (!out.prompt && positional.length) out.prompt = positional.join(' ')
  if (!out.prompt) out.readStdin = true
  return out
}

async function resolvePrompt(parsed: PromptArgs): Promise<string> {
  const stdin = parsed.readStdin ? await readStdin() : ''
  const prompt = parsed.prompt || stdin
  if (!prompt.trim()) throw new UsageError('agent prompt is empty')
  return prompt
}

async function presentStartedRun(context: CliContext, started: any, noWait: boolean, json: boolean): Promise<void> {
  const runId = String(started.run_id ?? '')
  if (!runId) throw new Error('agent API returned no run_id')
  if (noWait) {
    process.stdout.write(`${JSON.stringify(started, null, 2)}\n`)
    if (started.status === 'failed' || started.status === 'cancelled') process.exitCode = 1
    return
  }
  await waitAndPrintRun(context, runId, json)
}

async function waitAndPrintRun(context: CliContext, runId: string, json = false): Promise<void> {
  let cancelling = false
  const cancel = () => {
    if (cancelling) return
    cancelling = true
    void requestJson(context, 'DELETE', `/agents/runs/${encodeURIComponent(runId)}`)
      .then(() => process.exit(130), error => {
        process.stderr.write(`lodestar agent: cancellation failed: ${messageOf(error)}\n`)
        process.exit(1)
      })
  }
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    while (true) {
      const run = await requestJson(context, 'GET', `/agents/runs/${encodeURIComponent(runId)}`)
      if (run.status === 'needs_input' || run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
        printRun(run, json)
        if (run.status === 'failed' || run.status === 'cancelled') process.exitCode = 1
        return
      }
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}

export function extractProjectOption(argv: string[]): { project?: string; argv: string[] } {
  let project: string | undefined
  const remaining: string[] = []
  const paired = new Set(['--identity', '-i', '--effort', '--description', '--workdir', '--session', '--prompt',
    '--request', '--answer', '--request-id', '--requester', '--expected-binding', '--reason'])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    // `--` 之后保持原样交给子命令解析，避免把正文里的 --project 当成全局选项。
    if (arg === '--') {
      remaining.push(...argv.slice(i))
      break
    }
    if (arg === '--project') {
      if (project !== undefined) throw new UsageError('--project may only be specified once')
      project = requiredArg(argv[++i], '--project requires a project name')
    } else {
      remaining.push(arg)
      if (paired.has(arg) && i + 1 < argv.length) remaining.push(argv[++i])
    }
  }
  return { ...(project !== undefined ? { project } : {}), argv: remaining }
}

function cliContext(project?: string): CliContext {
  if (project !== undefined) {
    if (['LODESTAR_AGENT_ROLE', 'LODESTAR_AGENT_URL', 'LODESTAR_AGENT_CAPABILITY', 'DSH_LODESTAR_AGENT_CONTEXT']
      .some(key => process.env[key] !== undefined)) {
      throw new Error('Agent task calls must remain session-bound; --project is only for independent services and applications')
    }
    return { ...readAgentProjectClient(), project }
  }
  // 受管上下文由启动时给本进程注入的 LODESTAR_AGENT_URL/CAPABILITY 判定。DSH 启动时删掉它们，
  // 改由 DSH_LODESTAR_AGENT_CONTEXT 经 ShellEnv 传给自己的 shell 与原生后代；两者同时出现时，
  // DSH 上下文只能是宿主环境遗留的旧任务（例如 daemon 从受管 DSH shell 启动），不能借用。
  const baseUrl = String(process.env.LODESTAR_AGENT_URL ?? '').replace(/\/+$/, '')
  const capability = String(process.env.LODESTAR_AGENT_CAPABILITY ?? '')
  if (baseUrl && capability) return { baseUrl, capability }
  if (process.env.DSH_LODESTAR_AGENT_CONTEXT !== undefined) return dshDelegationContext(process.env.DSH_LODESTAR_AGENT_CONTEXT)
  throw new Error('lodestar agent must run inside a Lodestar-managed Agent session (missing capability)')
}

/** DSH 委派上下文须是 `{ baseUrl, capability }`，且 baseUrl 指向本机回环地址。 */
function dshDelegationContext(raw: string): CliContext {
  let context: { baseUrl?: unknown; capability?: unknown } | null = null
  try { context = JSON.parse(raw) } catch {}
  const baseUrl = typeof context?.baseUrl === 'string' ? context.baseUrl.replace(/\/+$/, '') : ''
  const capability = typeof context?.capability === 'string' ? context.capability.trim() : ''
  let local = false
  try {
    const url = new URL(baseUrl)
    local = (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url)
  } catch {}
  if (!local || !capability) throw new Error('invalid DSH Lodestar delegation context')
  return { baseUrl, capability }
}

function operatorCliContext(project?: string): CliContext {
  if (project === undefined) throw new Error('requests reconcile requires explicit --project mode')
  assertIndependentProjectCall()
  return { ...readAgentOperatorClient(), project }
}

function assertIndependentProjectCall(): void {
  if (['LODESTAR_AGENT_ROLE', 'LODESTAR_AGENT_URL', 'LODESTAR_AGENT_CAPABILITY', 'LODESTAR_AGENT_SESSION', 'DSH_LODESTAR_AGENT_CONTEXT']
    .some(key => process.env[key] !== undefined)) {
    throw new Error('Agent task calls must remain session-bound; --project is only for independent services and applications')
  }
}

async function requestJson(context: CliContext, method: string, path: string, body?: object): Promise<any> {
  const url = new URL(`${context.baseUrl}${path}`)
  if (context.project) url.searchParams.set('project', context.project)
  const response = await localFetch(url.toString(), {
    method,
    headers: {
      authorization: `Bearer ${context.capability}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  let value: any
  try { value = JSON.parse(text) }
  catch { throw new Error(`agent API ${method} ${path} returned HTTP ${response.status}: ${text || '(empty)'}`) }
  if (!response.ok) throw new Error(value?.error ?? `agent API HTTP ${response.status}`)
  return value
}

function formatIdentities(value: any): string {
  const lines = [`catalog ${value.catalog_generation ?? 'MISS'}`]
  for (const identity of value.identities ?? []) {
    lines.push([
      identity.status === 'ready' ? '✅' : 'MISS',
      identity.id,
      identity.display_name,
      identity.model,
      `default-effort=${identity.default_effort}`,
      identity.source_default ? 'source-default' : '',
      identity.reason ?? '',
    ].filter(Boolean).join(' · '))
  }
  for (const failure of value.source_failures ?? []) lines.push(`MISS · ${failure.display} · ${failure.reason}`)
  return `${lines.join('\n')}\n`
}

function printRun(run: any, json: boolean): void {
  process.stdout.write(json ? `${JSON.stringify(run, null, 2)}\n` : formatRun(run))
}

function formatRun(run: any): string {
  const command = `lodestar agent${run.binding === 'project' ? ` --project ${shellQuote(String(run.project))}` : ''}`
  const lines = [
    `# Lodestar agent ${run.run_id ?? 'MISS'}`,
    '',
    `- Status: ${run.status ?? 'MISS'}`,
    `- Depth: ${run.depth ?? 'MISS'}`,
    ...(run.binding === 'project' ? [`- Project: ${run.project}`] : []),
    `- Description: ${run.description ?? 'MISS'}`,
    `- Work directory: ${run.work_dir ?? 'MISS'}`,
    ...(run.parent_run_id ? [`- Parent: ${run.parent_run_id} (${run.parent_kind ?? 'delegate'})`] : []),
    ...(run.display === 'silent' ? ['- Display: silent (no group card)'] : []),
  ]
  if (run.error) lines.push(`- Error: ${run.error}`)
  for (const worker of run.workers ?? []) {
    lines.push('', `## ${worker.identity_name ?? worker.identity_id}`, '', `Status: ${worker.status}`)
    if (worker.model) lines.push(`Model: ${worker.model}${worker.effort ? ` · ${worker.effort}` : ''}`)
    if (worker.claude_account_id) {
      lines.push(`Claude account: ${worker.claude_account_name ?? worker.claude_account_id} ${worker.claude_account_quota ?? 'MISS'}`)
      if (worker.claude_account_pool) lines.push(`Claude accounts at start: ${worker.claude_account_pool}`)
    }
    if (worker.session_id) lines.push(`Session: ${worker.session_id}`)
    if (worker.error) lines.push('', `Error: ${worker.error}`)
    if (worker.pending_input) {
      lines.push('', `Input request: ${worker.pending_input.request_id}`)
      for (const question of worker.pending_input.questions ?? []) {
        lines.push(`- [${question.id}] ${question.question}`)
        if (question.options?.length) lines.push(`  Options: ${question.options.map((option: any) => option.label).join(' / ')}`)
      }
      lines.push('', 'Answer with:', `${command} answer ${shellQuote(run.run_id)} --identity ${shellQuote(worker.identity_id)} --request ${shellQuote(worker.pending_input.request_id)} --stdin`)
    }
    if (worker.output) lines.push('', worker.output)
    if (worker.session_id && worker.identity_id
      && ['completed', 'failed', 'cancelled'].includes(run.status)) {
      lines.push('', 'Continue with:',
        `${command} run --session ${shellQuote(worker.session_id)} --identity ${shellQuote(worker.identity_id)} --description '<brief next step>' --stdin`)
    }
  }
  if (run.presentation_errors?.length) {
    lines.push('', 'Presentation errors:', ...run.presentation_errors.map((error: string) => `- ${error}`))
  }
  return `${lines.join('\n')}\n`
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

function requiredArg(value: string | undefined, message: string): string {
  if (!value?.trim()) throw new UsageError(message)
  return value.trim()
}

export function usage(): string {
  return [
    'Usage:',
    '  lodestar agent --project <project-or-worktree> <command> [options]',
    '  lodestar agent identities [--json]',
    '  lodestar agent run --identity <id> [--identity <id>...] --description <summary> [--workdir <path>] [--evidence-dir <path>] [--effort <level>] [--card] [--json] --stdin',
    '  lodestar agent run --session <session_id> [--identity <id>] --description <summary> [--workdir <path>] [--evidence-dir <path>] [--effort <level>] [--card] [--json] --stdin',
    '  lodestar agent follow-up <run_id> [--identity <id>] --description <summary> [--workdir <path>] [--evidence-dir <path>] [--effort <level>] [--card] [--json] --stdin',
    '  lodestar agent answer <run_id> [--identity <id>] --request <id> (--answer key=value | --stdin)',
    '  lodestar agent status <run_id> [--json]',
    '  lodestar agent cancel <run_id>',
    '  lodestar agent --project <project> requests reconcile --request <id> --expected-binding <id> --stopped --reason <text> [--json]',
    '',
    'Claude subscription (claude-sub) Agent runs: at most 4 concurrent overall and 2 per account by default ([agent] claude_sub_max_concurrent / claude_sub_max_per_account in config.toml, or LODESTAR_CLAUDE_SUB_MAX_CONCURRENT / LODESTAR_CLAUDE_SUB_MAX_PER_ACCOUNT).',
    'The account is picked at admission by quota (5h used >= 80% or weekly >= 90% is excluded) and kept for the whole run; when no account can take it the run is rejected with CLAUDE_SUB_FULL (use another identity such as Codex Sol).',
    'Runs whose work_dir, Unity project or --evidence-dir overlaps an active run are queued (status queued, queued_reason) and start automatically in FIFO order.',
    'claude-sub 只开放 Opus（agent:Y2xhdWRlLXN1YgBvcHVz，别名 opus 跟随最新 Opus）；effort 仅 medium（默认，常规任务）/ max（难任务）。',
    '旧的 claude-sub 非 Opus run 仍可 follow-up / --session 续接原会话，但不能用于新任务。',
    'Use --prompt <text> instead of --stdin for inline input. --no-wait returns the started run as JSON.',
    'Agent task calls must use the managed-session context. --project is only for independent services and applications.',
    'Without --project, the existing managed-session context is required; invalid contexts never switch modes.',
    'Project run/follow-up: --request-id <unique-key> deduplicates retries; --requester <open_id> records the requester only.',
    'Project calls render no card by default; add --card to post the independent 项目任务 card in the bound conversation.',
    'Session-bound delegation always renders its card; --card is a no-op there and silent display is rejected.',
    'Project calls are non-interactive and never wait for answers. The answer command is only for session-bound delegation.',
    'Agent results and local artifact paths return to the caller. File-delivery markers are not executed.',
    '--session resumes the unique native session ID only within its registered project and conversation ID (chat_id).',
    'Unknown ownership and resumes across projects or conversation IDs are rejected, even with an explicit identity.',
    '--identity may change the model/source within the original backend; effort and project-local workdir may be overridden.',
    'The new run belongs to the current caller; the previous run keeps its original owner and cancellation scope.',
    '--workdir defaults to the managed-session or explicit-project directory; relative paths are resolved from it.',
    'New conversations and resumes stay within that project root. Resumes otherwise reuse the recorded directory.',
    'session_id is the stable native session ID, distinct from the binding conversation ID (chat_id); run_id identifies one invocation.',
    '--description is required for every run/follow-up: one short line, at most 60 characters, shown on the collapsed card when one is rendered.',
    'Each turn has a new run_id; workers[].session_id identifies the native Agent session.',
  ].join('\n')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 统一入口与旧 bin 共用的错误出口：--help 走 stdout，用法错误退出 2。 */
export function reportAgentError(error: unknown): void {
  if (error instanceof HelpRequest) {
    process.stdout.write(error.text.endsWith('\n') ? error.text : `${error.text}\n`)
    return
  }
  process.stderr.write(`lodestar agent: ${messageOf(error)}\n`)
  process.exitCode = error instanceof UsageError ? 2 : 1
}
