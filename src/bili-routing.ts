import type { McpServerConfig, Settings } from '@anthropic-ai/claude-agent-sdk'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { config } from './config'
import { log, logDiagnostic } from './log'

export interface BiliRoute {
  origin: string
  nodeCommand: string
  mcpScriptPath: string | null
  combinedCaPath: string | null
  codexDirectOnly?: boolean
}

export interface BiliClaudeLaunchInput {
  env: Record<string, string | undefined>
  settings?: Settings
  mcpServers?: Record<string, McpServerConfig>
  strictMcpConfig?: boolean
  controlOnly?: boolean
  hasLauncher?: boolean
}

export interface BiliClaudeLaunchResult {
  env: Record<string, string | undefined>
  settings?: Settings
  mcpServers?: Record<string, McpServerConfig>
  routed: boolean
}

export interface BiliCodexApiProviderLike {
  id: string
  name: string
  baseUrl: string
  envKey: string
}

export interface BiliCodexLaunchResult<T extends BiliCodexApiProviderLike> {
  env: Record<string, string | undefined>
  apiProvider?: T
  extraArgs: string[]
  routed: boolean
}

export interface BiliDshLaunchResult {
  env: Record<string, string | undefined>
  extraPatchRows: object[]
  routed: boolean
}

const LOOPBACK_NO_PROXY_HOSTS = ['127.0.0.1', 'localhost', '::1'] as const
const DEFAULT_ANTHROPIC_UPSTREAM = 'https://api.anthropic.com'
// dsh-llm-deepseek 的原生默认 base 是官方 Anthropic 兼容端点。这里必须带上
// `/anthropic`：否则 DSH 会把 `/v1/messages` 拼到 API 根路径上，上游返回 404
// （2026-12-11 实测：deepseek-official 会话经 bili 全量失败）。
const DEFAULT_DEEPSEEK_UPSTREAM = 'https://api.deepseek.com/anthropic'
const DEFAULT_AGY_UPSTREAM = 'https://daily-cloudcode-pa.googleapis.com'
const DSH_PI_AI_PROVIDERS = new Set(['zai-coding-cn', 'zai', 'openai-relay'])

export async function probeBiliHealth(origin: string, timeoutMs = 400): Promise<boolean> {
  try {
    const cleanOrigin = origin.trim().replace(/\/+$/, '')
    if (!cleanOrigin) return false
    const res = await fetch(`${cleanOrigin}/__bili/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return false
    const payload = await res.json() as { ok?: unknown } | null
    return payload?.ok === true
  } catch {
    return false
  }
}

/** Detect whether the local bili proxy is running in unproxied `direct` mode
 *  without a per-provider MITM proxy for `mitm://chatgpt.com`. */
export async function probeBiliCodexDirectOnly(origin: string, timeoutMs = 400): Promise<boolean> {
  const cleanOrigin = origin.trim().replace(/\/+$/, '')
  if (!cleanOrigin) return false
  try {
    const upstreamRes = await fetch(`${cleanOrigin}/__bili/upstream`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!upstreamRes.ok) return false
    const upstreamPayload = await upstreamRes.json() as { mode?: unknown; proxy?: unknown } | null
    if (
      upstreamPayload?.mode !== 'direct'
      || (typeof upstreamPayload?.proxy === 'string' && upstreamPayload.proxy.trim().length > 0)
    ) {
      return false
    }

    const cfgRes = await fetch(`${cleanOrigin}/__bili/config`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!cfgRes.ok) return false
    const cfgPayload = await cfgRes.json() as {
      upstreamProxy?: unknown
      upstreamProxyMode?: unknown
      providers?: unknown
    } | null
    if (
      (typeof cfgPayload?.upstreamProxy === 'string' && cfgPayload.upstreamProxy.trim().length > 0)
      || (typeof cfgPayload?.upstreamProxyMode === 'string' && cfgPayload.upstreamProxyMode !== 'direct')
    ) {
      return false
    }
    if (cfgPayload?.providers && typeof cfgPayload.providers === 'object' && !Array.isArray(cfgPayload.providers)) {
      for (const [key, val] of Object.entries(cfgPayload.providers)) {
        if (key.trim().replace(/\/+$/, '').toLowerCase() !== 'mitm://chatgpt.com') continue
        if (val && typeof val === 'object' && typeof (val as { proxy?: unknown }).proxy === 'string'
          && (val as { proxy: string }).proxy.trim().length > 0) {
          return false
        }
      }
    }
    return true
  } catch {
    return false
  }
}

function findNodeCommand(): string {
  if (!('bun' in process.versions)) return process.execPath
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node'
  const candidates = [
    ...(process.platform !== 'win32' ? ['/opt/homebrew/bin/node', '/usr/local/bin/node'] : []),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, exeName)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return 'node'
}

function findMcpScriptPath(): string | null {
  const binName = process.platform === 'win32' ? 'bili.cmd' : 'bili'
  const home = homedir()
  const biliCandidates = [
    join(home, '.local', 'bin', binName),
    ...(process.platform !== 'win32' ? ['/opt/homebrew/bin/bili', '/usr/local/bin/bili'] : []),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, binName)),
  ]
  for (const candidate of biliCandidates) {
    if (!existsSync(candidate)) continue
    try {
      const mcp = join(dirname(realpathSync(candidate)), 'mcp.js')
      if (existsSync(mcp)) return mcp
    } catch {
      // Ignore broken symlink and try the next candidate.
    }
  }
  const fallbackMcp = join(home, '.local', 'lib', 'node_modules', 'billion-context', 'dist', 'mcp.js')
  return existsSync(fallbackMcp) ? fallbackMcp : null
}

function findCombinedCaPath(): string | null {
  const dataHome = process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share')
  const candidate = join(dataHome, 'billion-context', 'ca', 'combined-ca.pem')
  return existsSync(candidate) ? candidate : null
}

export function discoverBiliAssets(): Omit<BiliRoute, 'origin'> {
  return {
    nodeCommand: findNodeCommand(),
    mcpScriptPath: findMcpScriptPath(),
    combinedCaPath: findCombinedCaPath(),
  }
}

export const biliRoutingRuntime = {
  testRoute: undefined as BiliRoute | null | undefined,
  probeHealth: probeBiliHealth,
  probeCodexDirectOnly: probeBiliCodexDirectOnly,
  discoverAssets: discoverBiliAssets,
}

let activeRoute: BiliRoute | null = null
let lastCheckedAt = 0
let lastHealthState: boolean | null = null
let inflightProbe: Promise<BiliRoute | null> | null = null
let monitorTimer: ReturnType<typeof setInterval> | null = null

export function resetBiliRoutingStateForTest(): void {
  stopBiliHealthMonitor()
  biliRoutingRuntime.testRoute = undefined
  biliRoutingRuntime.probeHealth = probeBiliHealth
  biliRoutingRuntime.probeCodexDirectOnly = probeBiliCodexDirectOnly
  biliRoutingRuntime.discoverAssets = discoverBiliAssets
  activeRoute = null
  lastCheckedAt = 0
  lastHealthState = null
  inflightProbe = null
}

export function currentBiliRoute(): BiliRoute | null {
  if (config.bili?.enabled === false) return null
  if (biliRoutingRuntime.testRoute !== undefined) return biliRoutingRuntime.testRoute
  if (process.env.NODE_ENV === 'test') return null
  return activeRoute
}

export function currentBiliCodexRoute(): BiliRoute | null {
  if (config.bili?.codex === false) return null
  return currentBiliRoute()
}

export function currentBiliAgyRoute(): BiliRoute | null {
  if (config.bili?.agy !== true) return null
  return currentBiliRoute()
}

export async function primeBiliRouting(): Promise<BiliRoute | null> {
  if (config.bili?.enabled === false) {
    activeRoute = null
    lastCheckedAt = Date.now()
    return null
  }
  if (biliRoutingRuntime.testRoute !== undefined) return biliRoutingRuntime.testRoute
  if (process.env.NODE_ENV === 'test') return null
  if (inflightProbe) return inflightProbe
  inflightProbe = (async () => {
    const origin = config.bili?.origin ?? 'http://127.0.0.1:8787'
    const healthy = await biliRoutingRuntime.probeHealth(origin)
    lastCheckedAt = Date.now()
    if (healthy) {
      const codexDirectOnly = await biliRoutingRuntime.probeCodexDirectOnly(origin)
      activeRoute = { origin, ...biliRoutingRuntime.discoverAssets(), codexDirectOnly }
      if (lastHealthState !== true) {
        lastHealthState = true
        log('bili.proxy.connected')
      }
      return activeRoute
    }
    activeRoute = null
    if (lastHealthState !== false) {
      lastHealthState = false
      logDiagnostic('bili.proxy.unavailable_passthrough')
    }
    return null
  })().finally(() => {
    inflightProbe = null
  })
  return inflightProbe
}

export async function ensureBiliRouteFresh(maxAgeMs = 10_000): Promise<BiliRoute | null> {
  if (config.bili?.enabled === false) return null
  if (biliRoutingRuntime.testRoute !== undefined) return biliRoutingRuntime.testRoute
  if (process.env.NODE_ENV === 'test') return null
  if (lastCheckedAt > 0 && Date.now() - lastCheckedAt <= maxAgeMs) {
    return currentBiliRoute()
  }
  return primeBiliRouting()
}

export function startBiliHealthMonitor(intervalMs = 15_000): void {
  if (process.env.NODE_ENV === 'test' && biliRoutingRuntime.testRoute === undefined) return
  if (config.bili?.enabled === false) return
  if (monitorTimer) return
  monitorTimer = setInterval(() => {
    void primeBiliRouting().catch(() => {})
  }, intervalMs)
  monitorTimer.unref?.()
}

export function stopBiliHealthMonitor(): void {
  if (!monitorTimer) return
  clearInterval(monitorTimer)
  monitorTimer = null
}

export function wrapBiliUpstream(origin: string, upstreamUrl: string): string {
  const cleanOrigin = origin.trim().replace(/\/+$/, '')
  const target = upstreamUrl.trim()
  if (!target) return upstreamUrl
  const prefix = `${cleanOrigin}/bili/`
  if (target.startsWith(prefix)) return target
  const wrappedMatch = /^https?:\/\/[^/]+\/bili\/(https?:\/\/.+)$/i.exec(target)
  if (wrappedMatch) return `${prefix}${wrappedMatch[1]}`
  return `${prefix}${target}`
}

function mergeNoProxyList(existing: string | undefined): string {
  const raw = existing?.trim() ?? ''
  if (!raw) return LOOPBACK_NO_PROXY_HOSTS.join(',')
  const parts = raw.split(',').map(part => part.trim()).filter(Boolean)
  if (parts.includes('*')) return raw
  const seen = new Set(parts.map(part => part.toLowerCase()))
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!seen.has(host)) {
      parts.push(host)
      seen.add(host)
    }
  }
  return parts.join(',')
}

export function mergeLoopbackNoProxy(env: Record<string, string | undefined>, alsoLowercase = false): void {
  env.NO_PROXY = mergeNoProxyList(env.NO_PROXY)
  if (env.no_proxy !== undefined || alsoLowercase) {
    env.no_proxy = mergeNoProxyList(env.no_proxy)
  }
}

export function applyBiliToClaudeLaunch(
  input: BiliClaudeLaunchInput,
  route: BiliRoute | null,
): BiliClaudeLaunchResult {
  if (!route || input.controlOnly || input.hasLauncher) {
    return {
      env: input.env,
      settings: input.settings,
      mcpServers: input.mcpServers,
      routed: false,
    }
  }
  const settingsEnv = input.settings?.env && typeof input.settings.env === 'object'
    ? input.settings.env
    : undefined
  const rawUpstream = settingsEnv?.ANTHROPIC_BASE_URL?.trim()
    || input.env.ANTHROPIC_BASE_URL?.trim()
    || DEFAULT_ANTHROPIC_UPSTREAM
  const wrapped = wrapBiliUpstream(route.origin, rawUpstream)
  const nextEnv: Record<string, string | undefined> = {
    ...input.env,
    ANTHROPIC_BASE_URL: wrapped,
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
    DISABLE_AUTO_COMPACT: '1',
  }
  mergeLoopbackNoProxy(nextEnv)
  const nextSettings: Settings | undefined = input.settings
    ? {
        ...input.settings,
        env: {
          ...(settingsEnv ?? {}),
          ANTHROPIC_BASE_URL: wrapped,
          CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
          DISABLE_AUTO_COMPACT: '1',
        },
      }
    : undefined
  const shouldInjectMcp = !input.strictMcpConfig && Boolean(route.mcpScriptPath) && !input.mcpServers?.bili
  const nextMcpServers: Record<string, McpServerConfig> | undefined = shouldInjectMcp
    ? {
        ...(input.mcpServers ?? {}),
        bili: {
          type: 'stdio',
          command: route.nodeCommand,
          args: [route.mcpScriptPath!],
          env: { BILI_MCP_PROXY: route.origin },
        },
      }
    : input.mcpServers
  return {
    env: nextEnv,
    settings: nextSettings,
    mcpServers: nextMcpServers,
    routed: true,
  }
}

function hasConflictingOutboundProxyForChatgpt(
  env: Record<string, string | undefined>,
  biliOrigin: string,
): boolean {
  const rawProxy = [
    env.https_proxy,
    env.HTTPS_PROXY,
    env.http_proxy,
    env.HTTP_PROXY,
    env.all_proxy,
    env.ALL_PROXY,
  ].find(value => typeof value === 'string' && value.trim().length > 0)?.trim()
  if (!rawProxy) return false

  const cleanBili = biliOrigin.trim().replace(/\/+$/, '').toLowerCase()
  let proxyOrigin: string
  try {
    proxyOrigin = new URL(rawProxy).origin.toLowerCase()
  } catch {
    proxyOrigin = rawProxy.replace(/\/+$/, '').toLowerCase()
  }
  if (proxyOrigin === cleanBili) return false

  const noProxy = (env.no_proxy ?? env.NO_PROXY ?? '').trim()
  if (noProxy) {
    for (const rawToken of noProxy.split(/[,;\s]+/)) {
      const token = rawToken.trim().replace(/:443$/i, '').toLowerCase()
      if (!token) continue
      if (token === '*' || token === 'chatgpt.com' || token === '.chatgpt.com') return false
    }
  }
  return true
}

export function applyBiliToCodexLaunch<T extends BiliCodexApiProviderLike>(
  input: { env: Record<string, string | undefined>; apiProvider?: T },
  route: BiliRoute | null,
): BiliCodexLaunchResult<T> {
  if (!route) {
    return {
      env: input.env,
      apiProvider: input.apiProvider,
      extraArgs: [],
      routed: false,
    }
  }
  if (input.apiProvider) {
    const nextEnv: Record<string, string | undefined> = { ...input.env }
    mergeLoopbackNoProxy(nextEnv)
    return {
      env: nextEnv,
      apiProvider: {
        ...input.apiProvider,
        baseUrl: wrapBiliUpstream(route.origin, input.apiProvider.baseUrl),
      },
      extraArgs: [],
      routed: true,
    }
  }
  if (route.codexDirectOnly && hasConflictingOutboundProxyForChatgpt(input.env, route.origin)) {
    logDiagnostic('bili.proxy.codex_direct_conflict_passthrough')
    return {
      env: input.env,
      apiProvider: undefined,
      extraArgs: [],
      routed: false,
    }
  }
  if (!route.combinedCaPath) {
    return {
      env: input.env,
      apiProvider: undefined,
      extraArgs: [],
      routed: false,
    }
  }
  const nextEnv: Record<string, string | undefined> = {
    ...input.env,
    HTTPS_PROXY: route.origin,
    HTTP_PROXY: route.origin,
    SSL_CERT_FILE: route.combinedCaPath,
    NODE_EXTRA_CA_CERTS: route.combinedCaPath,
  }
  mergeLoopbackNoProxy(nextEnv, true)
  const extraArgs = route.mcpScriptPath
    ? [
        '-c',
        `mcp_servers.bili={command=${JSON.stringify(route.nodeCommand)},args=[${JSON.stringify(route.mcpScriptPath)}],env={BILI_MCP_PROXY=${JSON.stringify(route.origin)}}}`,
      ]
    : []
  return {
    env: nextEnv,
    apiProvider: undefined,
    extraArgs,
    routed: true,
  }
}

export function applyBiliToDshLaunch(
  env: Record<string, string | undefined>,
  route: BiliRoute | null,
): BiliDshLaunchResult {
  if (!route) {
    return { env, extraPatchRows: [], routed: false }
  }
  const nextEnv: Record<string, string | undefined> = { ...env }
  mergeLoopbackNoProxy(nextEnv)
  const provider = nextEnv.LODESTAR_DSH_PROVIDER ?? 'deepseek-official'
  if (DSH_PI_AI_PROVIDERS.has(provider)) {
    const rawBase = nextEnv.LODESTAR_DSH_BASE_URL?.trim()
    if (rawBase) {
      nextEnv.LODESTAR_DSH_BASE_URL = wrapBiliUpstream(route.origin, rawBase)
    }
  } else {
    nextEnv.DEEPSEEK_BASE_URL = wrapBiliUpstream(
      route.origin,
      nextEnv.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_UPSTREAM,
    )
  }
  return {
    env: nextEnv,
    extraPatchRows: [
      { id: 'compaction-basic', config: { auto: false } },
      { id: 'command-compact', disabled: true },
    ],
    routed: true,
  }
}

export function applyBiliToAgyLaunch(
  env: Record<string, string | undefined>,
  route: BiliRoute | null,
): { env: Record<string, string | undefined>; routed: boolean } {
  if (!route) {
    return { env, routed: false }
  }
  const nextEnv: Record<string, string | undefined> = {
    ...env,
    CLOUD_CODE_URL: wrapBiliUpstream(route.origin, env.CLOUD_CODE_URL?.trim() || DEFAULT_AGY_UPSTREAM),
  }
  mergeLoopbackNoProxy(nextEnv)
  return { env: nextEnv, routed: true }
}
