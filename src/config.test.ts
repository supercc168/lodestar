import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseClaudeModelProfile, stripTomlComment } from './config-parse'
import { DEFAULT_CODEX_WATCHDOG, parseWatchdogSettings } from './turn-watchdog'

interface FreshConfigResult {
  exitCode: number
  stdout: string
  stderr: string
}

function loadFreshConfig(extraToml = '', feishuExtra: string[] = []): FreshConfigResult {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-config-fresh-'))
  const configFile = join(root, 'config.toml')
  const minimumConfig = [
    '[feishu]',
    'app_id = "cli_test"',
    'app_secret = "secret"',
    ...feishuExtra,
  ].join('\n')
  writeFileSync(configFile, `${minimumConfig}${extraToml ? `\n\n${extraToml.trim()}\n` : '\n'}`)

  try {
    const configModule = pathToFileURL(join(import.meta.dir, 'config.ts')).href
    const script = [
      `import { config } from ${JSON.stringify(configModule)}`,
      'process.stdout.write(JSON.stringify(config))',
    ].join('\n')
    const result = Bun.spawnSync({
      cmd: [process.execPath, '--eval', script],
      env: { ...process.env, LODESTAR_CONFIG: configFile },
    })

    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('parseClaudeModelProfile', () => {
  test('env_<NAME> 扁平标量收进 profile.env', () => {
    const profile = parseClaudeModelProfile({
      model: 'glm-5.3',
      base_url: 'https://open.bigmodel.cn/api/anthropic',
      auth_token: 'tok',
      effort: 'xhigh',
      env_ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3',
      env_ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5-turbo',
    })
    expect(profile.model).toBe('glm-5.3')
    expect(profile.base_url).toBe('https://open.bigmodel.cn/api/anthropic')
    expect(profile.env).toEqual({
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5-turbo',
    })
  })

  test('env_ 空值过滤、env_ 后无名为空不收、非 env_ 字段不受影响', () => {
    const profile = parseClaudeModelProfile({
      model: 'glm-5.3',
      env_ANTHROPIC_DEFAULT_HAIKU_MODEL: '', // 空值不收
      env_: 'nope', // env_ 后为空不收
      description: 'x',
    })
    expect(profile.env).toBeUndefined()
    expect(profile.description).toBe('x')
    expect(profile.model).toBe('glm-5.3')
  })
})

describe('stripTomlComment(引号感知注释剥离,上游 ec149d7)', () => {
  test('字符串值内的 # 保留(secret/token/URL 合法含 #)', () => {
    expect(stripTomlComment('app_secret = "se#cret"')).toBe('app_secret = "se#cret"')
    expect(stripTomlComment("auth_token = 'ab#cd'")).toBe("auth_token = 'ab#cd'")
    expect(stripTomlComment('base_url = "https://host/path#frag"')).toBe('base_url = "https://host/path#frag"')
  })

  test('引号外的行尾真注释被剥离', () => {
    expect(stripTomlComment('port = 9876 # default').trim()).toBe('port = 9876')
    expect(stripTomlComment('name = "x" # trailing').trim()).toBe('name = "x"')
    expect(stripTomlComment('# whole line comment')).toBe('')
    expect(stripTomlComment('plain = 1')).toBe('plain = 1')
  })

  test('双引号串内的转义引号不提前闭合字符串', () => {
    expect(stripTomlComment('v = "a\\"b#c" # cut').trim()).toBe('v = "a\\"b#c"')
  })

  test('端到端:含 # 的 app_secret 经 loadConfig 完整保留', () => {
    const result = loadFreshConfig([
      '[feishu]',
      'app_secret = "se#cret-with#hash"',
    ].join('\n'))
    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.feishu.app_secret).toBe('se#cret-with#hash')
  })
})

describe('Codex watchdog configuration', () => {
  test('derives parser fallbacks from DEFAULT_CODEX_WATCHDOG', () => {
    const savedDefaults = { ...DEFAULT_CODEX_WATCHDOG }
    try {
      Object.assign(DEFAULT_CODEX_WATCHDOG, {
        mode: 'warn',
        stallMs: 60_000,
        repeatNoopLimit: 3,
        silentWarnMs: 120_000,
        interruptGraceMs: 1_000,
      })

      expect(parseWatchdogSettings()).toEqual(DEFAULT_CODEX_WATCHDOG)
    } finally {
      Object.assign(DEFAULT_CODEX_WATCHDOG, savedDefaults)
    }
  })

  test('uses the fail-closed default policy', () => {
    const result = loadFreshConfig()

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).watchdog).toEqual({
      codexMode: 'recover_once',
      stallMs: 900_000,
      repeatNoopLimit: 10,
      silentWarnMs: 1_800_000,
      interruptGraceMs: 10_000,
    })
  })

  test('treats explicitly empty watchdog settings as defaults', () => {
    const result = loadFreshConfig(`
      [watchdog]
      codex_mode = ''
      stall_seconds = ''
      repeat_noop_limit = ''
      silent_warn_seconds = ''
      interrupt_grace_seconds = ''
    `)

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).watchdog).toEqual({
      codexMode: 'recover_once',
      stallMs: 900_000,
      repeatNoopLimit: 10,
      silentWarnMs: 1_800_000,
      interruptGraceMs: 10_000,
    })
  })

  test('parses quoted global settings and a project mode override', () => {
    const result = loadFreshConfig(`
      [watchdog]
      codex_mode = 'warn'
      stall_seconds = '1200'
      repeat_noop_limit = '12'
      silent_warn_seconds = '2400'
      interrupt_grace_seconds = '15'

      [projects.pokemon]
      watchdog_mode = 'off'
    `)

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const loaded = JSON.parse(result.stdout)
    expect(loaded.watchdog).toEqual({
      codexMode: 'warn',
      stallMs: 1_200_000,
      repeatNoopLimit: 12,
      silentWarnMs: 2_400_000,
      interruptGraceMs: 15_000,
    })
    expect(loaded.projects.pokemon.watchdogMode).toBe('off')
  })

  test.each([
    ['invalid mode', "codex_mode = 'aggressive'", 'watchdog.codex_mode'],
    ['stall below minimum', "stall_seconds = '59'", 'watchdog.stall_seconds'],
    ['stall above maximum', "stall_seconds = '86401'", 'watchdog.stall_seconds'],
    ['fractional stall', "stall_seconds = '90.5'", 'watchdog.stall_seconds'],
    ['repeat limit below minimum', "repeat_noop_limit = '2'", 'watchdog.repeat_noop_limit'],
    ['repeat limit above maximum', "repeat_noop_limit = '101'", 'watchdog.repeat_noop_limit'],
    [
      'silent warning before stall',
      "stall_seconds = '900'\nsilent_warn_seconds = '899'",
      'watchdog.silent_warn_seconds',
    ],
    ['silent warning above maximum', "silent_warn_seconds = '172801'", 'watchdog.silent_warn_seconds'],
    ['interrupt grace below minimum', "interrupt_grace_seconds = '0'", 'watchdog.interrupt_grace_seconds'],
    ['interrupt grace above maximum', "interrupt_grace_seconds = '61'", 'watchdog.interrupt_grace_seconds'],
  ])('rejects %s', (_label, setting, field) => {
    const result = loadFreshConfig(`[watchdog]\n${setting}`)

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain(field)
  })

  test('rejects an invalid project override without falling back to the global mode', () => {
    const result = loadFreshConfig(`
      [watchdog]
      codex_mode = 'warn'

      [projects.pokemon]
      watchdog_mode = 'aggressive'
    `)

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('projects.pokemon.watchdog_mode')
  })
})

describe('Claude subscription switch', () => {
  test.each([true, false])('parses enabled = %s', enabled => {
    const result = loadFreshConfig(`[token_source.claude-sub]\nenabled = ${enabled}`)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).token_sources['claude-sub'].enabled).toBe(enabled)
  })

  test('rejects an invalid enabled value', () => {
    const result = loadFreshConfig('[token_source.claude-sub]\nenabled = "off"')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[token_source.claude-sub].enabled 必须为 true 或 false')
  })
})


describe('[feishu].domain', () => {
  test('omitted domain keeps the feishu default', () => {
    const result = loadFreshConfig()
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).feishu.domain).toBeUndefined()
  })

  test('accepts named regions and normalizes custom https origins', () => {
    expect(JSON.parse(loadFreshConfig('', ['domain = "feishu"']).stdout).feishu.domain).toBe('feishu')
    expect(JSON.parse(loadFreshConfig('', ['domain = "lark"']).stdout).feishu.domain).toBe('lark')
    expect(JSON.parse(loadFreshConfig('', ['domain = "https://open.example.com/"']).stdout).feishu.domain)
      .toBe('https://open.example.com')
  })

  test.each(['""', '"http://open.example.com"', '"https://open.example.com/api"', '"lark2"'])(
    'rejects an invalid domain value: %s', value => {
      const result = loadFreshConfig('', [`domain = ${value}`])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('[feishu].domain')
    })
})

describe('runtime live_elapsed', () => {
  test('defaults to bucket when omitted', () => {
    const result = loadFreshConfig()
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).runtime.live_elapsed).toBe('bucket')
  })

  test('accepts bucket and second values case-insensitively', () => {
    const bucket = loadFreshConfig(`
      [runtime]
      live_elapsed = "Bucket"
    `)
    expect(bucket.exitCode).toBe(0)
    expect(JSON.parse(bucket.stdout).runtime.live_elapsed).toBe('bucket')

    const second = loadFreshConfig(`
      [runtime]
      live_elapsed = "SECOND"
    `)
    expect(second.exitCode).toBe(0)
    expect(JSON.parse(second.stdout).runtime.live_elapsed).toBe('second')
  })

  test('rejects unknown live_elapsed values', () => {
    const result = loadFreshConfig(`
      [runtime]
      live_elapsed = "realtime"
    `)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[runtime].live_elapsed')
    expect(result.stderr).toContain('realtime')
  })
})

describe('runtime agent_auto_update(上游 659dddb)', () => {
  test('缺省三开关全 false(默认关,D-06)', () => {
    const result = loadFreshConfig()
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: false, claude: false, dsh: false })
  })

  test('[runtime.agent_auto_update] 按 codex/claude/dsh 独立解析', () => {
    const result = loadFreshConfig(`
      [runtime.agent_auto_update]
      codex = true
      claude = false
      dsh = true
    `)
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: true, claude: false, dsh: true })
  })

  test('旧标量形态按原值迁移为三个开关并提示改用节形态', () => {
    const on = loadFreshConfig(`
      [runtime]
      agent_auto_update = true
    `)
    expect(on.exitCode).toBe(0)
    expect(JSON.parse(on.stdout).runtime.agent_auto_update).toEqual({ codex: true, claude: true, dsh: true })
    expect(on.stderr).toContain('agent_auto_update')

    const off = loadFreshConfig(`
      [runtime]
      agent_auto_update = false
    `)
    expect(off.exitCode).toBe(0)
    expect(JSON.parse(off.stdout).runtime.agent_auto_update).toEqual({ codex: false, claude: false, dsh: false })
  })

  test('未知 agent 名报错,不静默忽略', () => {
    const result = loadFreshConfig(`
      [runtime.agent_auto_update]
      codex = true
      gemini = true
    `)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('unknown [runtime.agent_auto_update] Agent')
    expect(result.stderr).toContain('gemini')
  })

  test('节形态与旧标量同时出现即互斥报错', () => {
    const result = loadFreshConfig(`
      [runtime]
      agent_auto_update = true

      [runtime.agent_auto_update]
      codex = true
    `)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('cannot be combined')
  })

  test('非法布尔值报错', () => {
    const result = loadFreshConfig(`
      [runtime.agent_auto_update]
      codex = yes
    `)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[runtime.agent_auto_update].codex must be true or false')
  })
})

describe('[deepseek-harness] 账号段(D-08 双轨:与 [claude.models.deepseek] 互不相读)', () => {
  test('缺段为 undefined,不写任何默认凭据', () => {
    const result = loadFreshConfig()
    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.deepseek_harness).toBeUndefined()
  })

  test('有段时逐字段解析为标量(display/api_key/base_url/model/effort/bin)', () => {
    const result = loadFreshConfig(`
      [deepseek-harness]
      display = "DSH 账号"
      api_key = "sk-dsh"
      base_url = "https://api.deepseek.com"
      model = "deepseek-v4-pro"
      effort = "high"
      bin = "/opt/node/bin/node"
    `)
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const parsed = JSON.parse(result.stdout)
    expect(parsed.deepseek_harness).toEqual({
      display: 'DSH 账号',
      api_key: 'sk-dsh',
      base_url: 'https://api.deepseek.com',
      model: 'deepseek-v4-pro',
      effort: 'high',
      bin: '/opt/node/bin/node',
    })
    // 双轨:DSH 段不渗进 claude 兼容 deepseek 档的读取面
    expect(parsed.claude.models.deepseek).toBeUndefined()
  })

  test('段内空标量被忽略,不产生空字符串字段', () => {
    const result = loadFreshConfig(`
      [deepseek-harness]
      api_key = "sk-dsh"
      model = "   "
    `)
    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.deepseek_harness).toEqual({ api_key: 'sk-dsh' })
  })
})

describe('configured project paths', () => {
  test('resolves relative projects_root and project cwd values to absolute paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'lodestar-config-paths-'))
    const baseDir = join(root, 'daemon-cwd')
    const configDir = join(root, 'config')
    mkdirSync(baseDir)
    mkdirSync(configDir)
    const configFile = join(configDir, 'config.toml')
    writeFileSync(configFile, [
      '[feishu]',
      'app_id = "cli_test"',
      'app_secret = "secret"',
      '',
      '[runtime]',
      'projects_root = "feishu_robot"',
      '',
      '[projects.meme]',
      'cwd = "external/meme"',
      '',
      '[projects.home]',
      'cwd = "~/external/home-project"',
      '',
      '[projects.blank]',
      'cwd = "   "',
      '',
    ].join('\n'))

    try {
      const resolvedBaseDir = realpathSync(baseDir)
      const configModule = pathToFileURL(join(import.meta.dir, 'config.ts')).href
      const script = [
        `import { config } from ${JSON.stringify(configModule)}`,
        'process.stdout.write(JSON.stringify({',
        '  projectsRoot: config.runtime.projects_root,',
        '  projectCwd: config.projects.meme?.cwd,',
        '  homeProjectCwd: config.projects.home?.cwd,',
        '  blankProjectCwd: config.projects.blank?.cwd ?? null,',
        '}))',
      ].join('\n')
      const result = Bun.spawnSync({
        cmd: [process.execPath, '--eval', script],
        cwd: baseDir,
        env: { ...process.env, LODESTAR_CONFIG: configFile },
      })

      expect(result.exitCode).toBe(0)
      expect(result.stderr.toString()).toBe('')
      expect(JSON.parse(result.stdout.toString())).toEqual({
        projectsRoot: resolve(resolvedBaseDir, 'feishu_robot'),
        projectCwd: resolve(resolvedBaseDir, 'external/meme'),
        homeProjectCwd: resolve(homedir(), 'external/home-project'),
        blankProjectCwd: null,
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('runtime agent_auto_update', () => {
  test('existing configurations disable Agent auto-update by default', () => {
    const result = loadFreshConfig()
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: false, claude: false, dsh: false })
  })

  test.each(['codex', 'claude', 'dsh'] as const)('enabling %s leaves the other Agents disabled', agent => {
    const result = loadFreshConfig(`[runtime.agent_auto_update]\n${agent} = true`)
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: false, claude: false, dsh: false, [agent]: true })
  })

  test('accepts a mix of independent switches', () => {
    const result = loadFreshConfig('[runtime.agent_auto_update]\ncodex = true\nclaude = false\ndsh = true')
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: true, claude: false, dsh: true })
  })

  test('migrates the legacy boolean without changing the configured update choice', () => {
    for (const value of ['true', 'false']) {
      const result = loadFreshConfig(`[runtime]\nagent_auto_update = ${value}`)
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: value === 'true', claude: value === 'true', dsh: value === 'true' })
      expect(result.stderr).toContain('旧 agent_auto_update 总开关已按原值映射为三个开关')
    }
  })

  test('rejects an invalid update preference instead of silently changing it', () => {
    const result = loadFreshConfig('[runtime]\nagent_auto_update = "yes"')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[runtime].agent_auto_update must be true or false')
  })

  test('rejects invalid per-Agent values and unknown Agent names', () => {
    const invalid = loadFreshConfig('[runtime.agent_auto_update]\nclaude = "yes"')
    expect(invalid.exitCode).not.toBe(0)
    expect(invalid.stderr).toContain('[runtime.agent_auto_update].claude must be true or false')
    const unknown = loadFreshConfig('[runtime.agent_auto_update]\nclaud = true')
    expect(unknown.exitCode).not.toBe(0)
    expect(unknown.stderr).toContain('unknown [runtime.agent_auto_update] Agent "claud"')
  })

  test('rejects combining the legacy scalar with independent switches', () => {
    const result = loadFreshConfig('[runtime]\nagent_auto_update = true\n[runtime.agent_auto_update]\ncodex = false')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('cannot be combined')
  })
})

describe('TOML scalar parsing', () => {
  test('keeps # inside quoted credentials while stripping a real comment', () => {
    const result = loadFreshConfig(`
      [feishu]
      app_secret = "sec#ret" # operator note
    `)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).feishu.app_secret).toBe('sec#ret')
  })

  test('a quoted table name with ] is a table of its own; its keys never land in the table above', () => {
    const result = loadFreshConfig(`
      [codex.env]
      CODEX_FLAG = "1"
      [projects."repo[wt]"] # worktree
      cwd = "/abs/repo[wt]"
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.codex.env).toEqual({ CODEX_FLAG: '1' })
    expect(Object.values(parsed.projects)).toEqual([{ cwd: '/abs/repo[wt]' }])
  })

  test('accepts only loopback notify binds', () => {
    for (const [bind, expected] of [['127.0.0.1', '127.0.0.1'], ['::1', '::1'], ['[::1]', '::1'], ['localhost', 'localhost']] as const) {
      const result = loadFreshConfig(`[notify]\nbind = "${bind}"`)
      expect(result.exitCode, `${bind}: ${result.stderr}`).toBe(0)
      expect(JSON.parse(result.stdout).notify.bind).toBe(expected)
    }
    // A `*.localhost` name is loopback only for RFC 6761 resolvers; the Agent API URL would not be trusted.
    for (const bind of ['0.0.0.0', '::', '192.168.1.10', 'example.com', 'notify.localhost']) {
      const result = loadFreshConfig(`[notify]\nbind = "${bind}"`)
      expect(result.exitCode, bind).not.toBe(0)
      expect(result.stderr).toContain('must be a loopback address')
    }
  })

  test('rejects a notify port with trailing junk', () => {
    const result = loadFreshConfig(`
      [notify]
      port = "9876junk"
    `)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[notify].port must be an integer')
  })

  test('parses [bili] defaults, opt-out, and validates loopback origin', () => {
    const defaults = loadFreshConfig('')
    expect(defaults.exitCode, defaults.stderr).toBe(0)
    expect(JSON.parse(defaults.stdout).bili).toEqual({
      enabled: true,
      origin: 'http://127.0.0.1:8787',
      codex: true,
      agy: false,
      codexCompactMib: 256,
    })

    const custom = loadFreshConfig(`
      [bili]
      enabled = false
      origin = "http://localhost:18787/"
      codex = false
      agy = true
      codex_compact_mib = 300
    `)
    expect(custom.exitCode, custom.stderr).toBe(0)
    expect(JSON.parse(custom.stdout).bili).toEqual({
      enabled: false,
      origin: 'http://localhost:18787',
      codex: false,
      agy: true,
      codexCompactMib: 300,
    })

    const disabledAutoCompact = loadFreshConfig('[bili]\ncodex_compact_mib = 0')
    expect(disabledAutoCompact.exitCode, disabledAutoCompact.stderr).toBe(0)
    expect(JSON.parse(disabledAutoCompact.stdout).bili.codexCompactMib).toBe(0)

    const badEnabled = loadFreshConfig('[bili]\nenabled = "yes"')
    expect(badEnabled.exitCode).not.toBe(0)
    expect(badEnabled.stderr).toContain('[bili].enabled must be true or false')

    const badCodex = loadFreshConfig('[bili]\ncodex = "yes"')
    expect(badCodex.exitCode).not.toBe(0)
    expect(badCodex.stderr).toContain('[bili].codex must be true or false')

    const badAgy = loadFreshConfig('[bili]\nagy = "yes"')
    expect(badAgy.exitCode).not.toBe(0)
    expect(badAgy.stderr).toContain('[bili].agy must be true or false')

    for (const badMib of ['-1', '12.5', '513', '"256mib"', '"abc"']) {
      const bad = loadFreshConfig(`[bili]\ncodex_compact_mib = ${badMib}`)
      expect(bad.exitCode, badMib).not.toBe(0)
      expect(bad.stderr).toContain('[bili].codex_compact_mib must be an integer between 0 and 512')
    }

    for (const badOrigin of [
      'https://user:pass@127.0.0.1:8787',
      'http://192.168.1.10:8787',
      'http://127.0.0.1:8787/bili',
      'ftp://127.0.0.1:8787',
    ]) {
      const bad = loadFreshConfig(`[bili]\norigin = "${badOrigin}"`)
      expect(bad.exitCode, badOrigin).not.toBe(0)
      expect(bad.stderr).toContain('[bili].origin must be a loopback http(s) origin')
    }
  })
})
