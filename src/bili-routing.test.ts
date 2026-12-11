import { describe, expect, test } from 'bun:test'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  applyBiliToAgyLaunch,
  applyBiliToClaudeLaunch,
  applyBiliToCodexLaunch,
  applyBiliToDshLaunch,
  biliRoutingRuntime,
  currentBiliAgyRoute,
  currentBiliCodexRoute,
  probeBiliCodexDirectOnly,
  probeBiliHealth,
  resetBiliRoutingStateForTest,
  wrapBiliUpstream,
  type BiliRoute,
} from './bili-routing'
import { config } from './config'
import { dshProviderPatches } from './dsh-runtime'

const SAMPLE_ROUTE: BiliRoute = {
  origin: 'http://127.0.0.1:8787',
  nodeCommand: '/opt/homebrew/bin/node',
  mcpScriptPath: '/Users/test/.local/lib/node_modules/billion-context/dist/mcp.js',
  combinedCaPath: '/Users/test/.local/share/billion-context/ca/combined-ca.pem',
}

async function withHttpServer(
  handler: RequestListener,
  fn: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${addr.port}`
  try {
    await fn(origin)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

describe('wrapBiliUpstream', () => {
  test('wraps raw upstream and remains idempotent across origins', () => {
    expect(wrapBiliUpstream('http://127.0.0.1:8787/', 'https://api.anthropic.com'))
      .toBe('http://127.0.0.1:8787/bili/https://api.anthropic.com')
    expect(wrapBiliUpstream('http://127.0.0.1:8787', 'http://127.0.0.1:8787/bili/https://api.anthropic.com'))
      .toBe('http://127.0.0.1:8787/bili/https://api.anthropic.com')
    expect(wrapBiliUpstream('http://127.0.0.1:8787', 'http://127.0.0.1:18787/bili/https://relay.example.com/v1'))
      .toBe('http://127.0.0.1:8787/bili/https://relay.example.com/v1')
    expect(wrapBiliUpstream('http://127.0.0.1:8787', '')).toBe('')
  })
})

describe('probeBiliHealth', () => {
  test('returns true only for /__bili/health with ok:true and fails open otherwise', async () => {
    await withHttpServer((req, res) => {
      if (req.url === '/__bili/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    }, async origin => {
      expect(await probeBiliHealth(origin, 1000)).toBe(true)
    })

    await withHttpServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false }))
    }, async origin => {
      expect(await probeBiliHealth(origin, 1000)).toBe(false)
    })

    const deadServer = createServer()
    await new Promise<void>(resolve => deadServer.listen(0, '127.0.0.1', () => resolve()))
    const deadPort = (deadServer.address() as AddressInfo).port
    await new Promise<void>(resolve => deadServer.close(() => resolve()))
    expect(await probeBiliHealth(`http://127.0.0.1:${deadPort}`, 300)).toBe(false)
  })
})

describe('probeBiliCodexDirectOnly', () => {
  test('detects unproxied direct bili mode without chatgpt.com provider proxy and fails open on errors', async () => {
    await withHttpServer((req, res) => {
      if (req.url === '/__bili/upstream') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ mode: 'direct', proxy: null }))
        return
      }
      if (req.url === '/__bili/config') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          upstreamProxyMode: 'direct',
          upstreamProxy: null,
          providers: { 'https://open.bigmodel.cn': { proxy: '' } },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    }, async origin => {
      expect(await probeBiliCodexDirectOnly(origin, 1000)).toBe(true)
    })

    await withHttpServer((req, res) => {
      if (req.url === '/__bili/upstream') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ mode: 'auto', proxy: 'http://127.0.0.1:7890/' }))
        return
      }
      res.writeHead(404)
      res.end()
    }, async origin => {
      expect(await probeBiliCodexDirectOnly(origin, 1000)).toBe(false)
    })

    await withHttpServer((req, res) => {
      if (req.url === '/__bili/upstream') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ mode: 'direct', proxy: null }))
        return
      }
      if (req.url === '/__bili/config') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          upstreamProxyMode: 'direct',
          upstreamProxy: null,
          providers: { 'https://chatgpt.com': { proxy: 'http://127.0.0.1:7890' } },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    }, async origin => {
      expect(await probeBiliCodexDirectOnly(origin, 1000)).toBe(false)
    })

    await withHttpServer((_req, res) => {
      res.writeHead(404)
      res.end()
    }, async origin => {
      expect(await probeBiliCodexDirectOnly(origin, 1000)).toBe(false)
    })
  })
})

describe('applyBiliToClaudeLaunch', () => {
  test('routes claude-sub official subscription via env + settings + bili MCP', () => {
    const result = applyBiliToClaudeLaunch({
      env: {
        PATH: '/usr/bin',
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      },
      settings: {
        apiKeyHelper: '',
        forceLoginMethod: 'claudeai',
        env: {
          ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
          CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
        },
      },
    }, SAMPLE_ROUTE)

    expect(result.routed).toBe(true)
    expect(result.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8787/bili/https://api.anthropic.com')
    expect(result.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS).toBe('1')
    expect(result.env.DISABLE_AUTO_COMPACT).toBe('1')
    expect(result.env.NO_PROXY).toContain('127.0.0.1')
    expect(result.settings?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8787/bili/https://api.anthropic.com')
    expect(result.settings?.env?.CLAUDE_CODE_NO_MODEL_FALLBACK).toBe('1')
    expect(result.settings?.env?.DISABLE_AUTO_COMPACT).toBe('1')
    expect(result.mcpServers?.bili).toEqual({
      type: 'stdio',
      command: SAMPLE_ROUTE.nodeCommand,
      args: [SAMPLE_ROUTE.mcpScriptPath!],
      env: { BILI_MCP_PROXY: SAMPLE_ROUTE.origin },
    })
  })

  test('routes third-party relay and falls back to wire mode under strictMcpConfig', () => {
    const result = applyBiliToClaudeLaunch({
      env: { ANTHROPIC_BASE_URL: 'https://lumio.example.com/anthropic' },
      strictMcpConfig: true,
    }, SAMPLE_ROUTE)

    expect(result.routed).toBe(true)
    expect(result.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8787/bili/https://lumio.example.com/anthropic')
    expect(result.mcpServers).toBeUndefined()
  })

  test('skips controlOnly, launcher-backed (reclaude), and null route', () => {
    const baseEnv = { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }
    expect(applyBiliToClaudeLaunch({ env: baseEnv, controlOnly: true }, SAMPLE_ROUTE).routed).toBe(false)
    expect(applyBiliToClaudeLaunch({ env: baseEnv, hasLauncher: true }, SAMPLE_ROUTE).routed).toBe(false)
    const passthrough = applyBiliToClaudeLaunch({ env: baseEnv }, null)
    expect(passthrough.routed).toBe(false)
    expect(passthrough.env.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com')
  })
})

describe('applyBiliToCodexLaunch', () => {
  test('routes codex-sub official subscription via cert-MITM env and -c mcp_servers.bili', () => {
    const result = applyBiliToCodexLaunch({ env: { PATH: '/usr/bin' } }, SAMPLE_ROUTE)
    expect(result.routed).toBe(true)
    expect(result.apiProvider).toBeUndefined()
    expect(result.env.HTTPS_PROXY).toBe('http://127.0.0.1:8787')
    expect(result.env.HTTP_PROXY).toBe('http://127.0.0.1:8787')
    expect(result.env.SSL_CERT_FILE).toBe(SAMPLE_ROUTE.combinedCaPath!)
    expect(result.env.NODE_EXTRA_CA_CERTS).toBe(SAMPLE_ROUTE.combinedCaPath!)
    expect(result.env.NO_PROXY).toContain('127.0.0.1')
    expect(result.env.no_proxy).toContain('localhost')
    expect(result.extraArgs).toHaveLength(2)
    expect(result.extraArgs[0]).toBe('-c')
    expect(result.extraArgs[1]).toContain('mcp_servers.bili=')
    expect(result.extraArgs[1]).toContain('BILI_MCP_PROXY="http://127.0.0.1:8787"')
  })

  test('fails open for codex-sub when combined CA bundle is missing', () => {
    const noCaRoute: BiliRoute = { ...SAMPLE_ROUTE, combinedCaPath: null }
    const result = applyBiliToCodexLaunch({ env: { PATH: '/usr/bin' } }, noCaRoute)
    expect(result.routed).toBe(false)
    expect(result.env.HTTPS_PROXY).toBeUndefined()
    expect(result.extraArgs).toEqual([])
  })

  test('routes third-party Codex apiProvider via /bili/ baseUrl in flat wire mode', () => {
    const result = applyBiliToCodexLaunch({
      env: { LODESTAR_CODEX_RELAY_KEY: 'sk-test' },
      apiProvider: {
        id: 'lodestar_relay',
        name: 'Relay',
        baseUrl: 'https://relay.example.com/v1',
        envKey: 'LODESTAR_CODEX_RELAY_KEY',
      },
    }, SAMPLE_ROUTE)

    expect(result.routed).toBe(true)
    expect(result.apiProvider?.baseUrl).toBe('http://127.0.0.1:8787/bili/https://relay.example.com/v1')
    expect(result.env.HTTPS_PROXY).toBeUndefined()
    expect(result.extraArgs).toEqual([])
  })

  test('preserves codex-sub outbound proxy when bili is direct-only and avoids clobbering it', () => {
    const directOnlyRoute: BiliRoute = { ...SAMPLE_ROUTE, codexDirectOnly: true }
    const skipped = applyBiliToCodexLaunch({
      env: { PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:7890' },
    }, directOnlyRoute)
    expect(skipped.routed).toBe(false)
    expect(skipped.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(skipped.extraArgs).toEqual([])

    const noOutboundProxy = applyBiliToCodexLaunch({ env: { PATH: '/usr/bin' } }, directOnlyRoute)
    expect(noOutboundProxy.routed).toBe(true)
    expect(noOutboundProxy.env.HTTPS_PROXY).toBe('http://127.0.0.1:8787')

    const bypassedViaNoProxy = applyBiliToCodexLaunch({
      env: { PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost,chatgpt.com' },
    }, directOnlyRoute)
    expect(bypassedViaNoProxy.routed).toBe(true)
    expect(bypassedViaNoProxy.env.HTTPS_PROXY).toBe('http://127.0.0.1:8787')

    const upstreamEnabledRoute: BiliRoute = { ...SAMPLE_ROUTE, codexDirectOnly: false }
    const routed = applyBiliToCodexLaunch({
      env: { PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:7890' },
    }, upstreamEnabledRoute)
    expect(routed.routed).toBe(true)
    expect(routed.env.HTTPS_PROXY).toBe('http://127.0.0.1:8787')

    const relay = applyBiliToCodexLaunch({
      env: { LODESTAR_CODEX_RELAY_KEY: 'sk-test', HTTPS_PROXY: 'http://127.0.0.1:7890' },
      apiProvider: {
        id: 'lodestar_relay',
        name: 'Relay',
        baseUrl: 'https://relay.example.com/v1',
        envKey: 'LODESTAR_CODEX_RELAY_KEY',
      },
    }, directOnlyRoute)
    expect(relay.routed).toBe(true)
    expect(relay.apiProvider?.baseUrl).toBe('http://127.0.0.1:8787/bili/https://relay.example.com/v1')
  })

  test('currentBiliCodexRoute defaults to enabled and respects [bili].codex and [bili].enabled', () => {
    const prevCodex = config.bili.codex
    const prevEnabled = config.bili.enabled
    try {
      biliRoutingRuntime.testRoute = SAMPLE_ROUTE
      config.bili.enabled = true
      config.bili.codex = true
      expect(currentBiliCodexRoute()).toEqual(SAMPLE_ROUTE)

      config.bili.codex = false
      expect(currentBiliCodexRoute()).toBeNull()

      config.bili.codex = true
      config.bili.enabled = false
      expect(currentBiliCodexRoute()).toBeNull()
    } finally {
      config.bili.codex = prevCodex
      config.bili.enabled = prevEnabled
      resetBiliRoutingStateForTest()
    }
  })
})

describe('applyBiliToDshLaunch', () => {
  test('routes deepseek-official and disables native auto-compaction', () => {
    const applied = applyBiliToDshLaunch({
      LODESTAR_DSH_PROVIDER: 'deepseek-official',
      DEEPSEEK_API_KEY: 'sk-ds',
    }, SAMPLE_ROUTE)

    expect(applied.routed).toBe(true)
    // 必须保留 DSH 原生默认端点里的 /anthropic：只包 API 根会 404。
    expect(applied.env.DEEPSEEK_BASE_URL).toBe('http://127.0.0.1:8787/bili/https://api.deepseek.com/anthropic')
    expect(applied.extraPatchRows).toEqual([
      { id: 'compaction-basic', config: { auto: false } },
      { id: 'command-compact', disabled: true },
    ])
  })

  test('keeps an explicit deepseek-official base URL instead of the native default', () => {
    const applied = applyBiliToDshLaunch({
      LODESTAR_DSH_PROVIDER: 'deepseek-official',
      DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
    }, SAMPLE_ROUTE)

    expect(applied.env.DEEPSEEK_BASE_URL).toBe('http://127.0.0.1:8787/bili/https://api.deepseek.com/anthropic')
  })

  test('routes zai-coding-cn and openai-relay via dshProviderPatches', () => {
    for (const [provider, base] of [
      ['zai-coding-cn', 'https://open.bigmodel.cn/api/coding/paas/v4'],
      ['openai-relay', 'https://relay.example.com/v1'],
    ] as const) {
      const applied = applyBiliToDshLaunch({
        LODESTAR_DSH_PROVIDER: provider,
        LODESTAR_DSH_BASE_URL: base,
      }, SAMPLE_ROUTE)
      const patches = dshProviderPatches(applied.env) as Array<{ id: string; config?: any }>
      const piAi = patches.find(row => row.id === 'llm-pi-ai')
      expect(piAi?.config?.providers?.[provider]?.baseURL).toBe(`http://127.0.0.1:8787/bili/${base}`)
    }
  })
})

describe('applyBiliToAgyLaunch', () => {
  test('sets CLOUD_CODE_URL for default and custom endpoints', () => {
    const def = applyBiliToAgyLaunch({ PATH: '/usr/bin' }, SAMPLE_ROUTE)
    expect(def.routed).toBe(true)
    expect(def.env.CLOUD_CODE_URL).toBe('http://127.0.0.1:8787/bili/https://daily-cloudcode-pa.googleapis.com')

    const custom = applyBiliToAgyLaunch({ CLOUD_CODE_URL: 'https://custom-agy.example.com' }, SAMPLE_ROUTE)
    expect(custom.routed).toBe(true)
    expect(custom.env.CLOUD_CODE_URL).toBe('http://127.0.0.1:8787/bili/https://custom-agy.example.com')

    expect(applyBiliToAgyLaunch({ PATH: '/usr/bin' }, null).routed).toBe(false)
  })

  test('currentBiliAgyRoute defaults to disabled and respects [bili].agy opt-in', () => {
    const prevAgy = config.bili.agy
    const prevEnabled = config.bili.enabled
    try {
      biliRoutingRuntime.testRoute = SAMPLE_ROUTE
      config.bili.enabled = true
      config.bili.agy = false
      expect(currentBiliAgyRoute()).toBeNull()

      config.bili.agy = true
      expect(currentBiliAgyRoute()).toEqual(SAMPLE_ROUTE)

      config.bili.enabled = false
      expect(currentBiliAgyRoute()).toBeNull()
    } finally {
      config.bili.agy = prevAgy
      config.bili.enabled = prevEnabled
      resetBiliRoutingStateForTest()
    }
  })
})
