/**
 * turns map V4 状态层测试(上游 ff44afb feishu-turns-map.test.ts 按本地承接)。
 *
 * Harness 说明(开放问题 3 例外通道,理由入 04-02-SUMMARY):bunfig [test].preload
 * 在任何测试文件加载前注册 feishu-test-mock 的 mock.module('./feishu'),进程内
 * 一切 './feishu' import 都拿到 mock —— 锚模式无法在本进程触达真实模块级 map。
 * 故采用上游同款子进程 fresh-state harness:Bun.spawnSync(bun --eval) + 临时
 * LODESTAR_DATA_DIR/LODESTAR_CONFIG(bun run 不加载 [test].preload,子进程拿到
 * 真实 feishu.ts;config 模板与 01-02 test-preload 本地 schema 一致)。
 */
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateConversationLaunch } from './conversation'

interface FreshResult { exitCode: number; stdout: string; stderr: string }

function runFreshState(
  work: string,
  initialFiles: Record<string, unknown> = {},
): FreshResult {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-turns-map-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  for (const [name, value] of Object.entries(initialFiles)) {
    writeFileSync(join(dataDir, name), JSON.stringify(value, null, 2) + '\n')
  }
  const configFile = join(root, 'config.toml')
  writeFileSync(configFile, [
    '[feishu]',
    'app_id = "t"',
    'app_secret = "t"',
    '',
    '[runtime]',
    `projects_root = "${root.replace(/\\/g, '\\\\')}"`,
    '',
  ].join('\n'))
  const feishuModule = pathToFileURL(join(import.meta.dir, 'feishu.ts')).href
  const script = `
    import * as feishu from ${JSON.stringify(feishuModule)}
    import { mkdirSync, readFileSync, rmSync } from 'node:fs'
    import { join } from 'node:path'
    const __dataDir = ${JSON.stringify(dataDir)}
    const __read = name => JSON.parse(readFileSync(join(__dataDir, name), 'utf8'))
    const __out = value => process.stdout.write('@@@' + JSON.stringify(value) + '@@@')
    ${work}
  `
  try {
    const result = Bun.spawnSync({
      cmd: [process.execPath, '--eval', script],
      env: { ...process.env, LODESTAR_DATA_DIR: dataDir, LODESTAR_CONFIG: configFile },
    })
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function extract(result: FreshResult): any {
  const marker = result.stdout.match(/@@@([\s\S]*?)@@@/)
  if (!marker) {
    throw new Error(
      `no @@@ marker (exitCode=${result.exitCode})\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    )
  }
  return JSON.parse(marker[1])
}

describe('session turn checkpoint persistence', () => {
  // ── Alive-on-shutdown marker(上游 alive marker 三例 + 本地写路径定型) ──
  test('the alive marker survives repeated reads and atomic writes across boots', () => {
    const result = runFreshState(`
      const first = feishu.readAliveMarker()
      const second = feishu.readAliveMarker()
      feishu.writeAliveMarker(['b'])
      __out({ first, second, saved: __read('alive-on-shutdown.json'), nextBoot: feishu.readAliveMarker() })
    `, { 'alive-on-shutdown.json': ['a', 'b'] })
    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({ first: ['a', 'b'], second: ['a', 'b'], saved: ['b'], nextBoot: ['b'] })
  }, 60_000)

  test('an invalid alive marker fails visibly instead of being treated as an empty recovery list', () => {
    for (const marker of [{ a: true }, ['a', 7], ['']]) {
      const result = runFreshState(`
        let error = null
        try { feishu.readAliveMarker() } catch (cause) { error = cause.message }
        __out({ error, saved: __read('alive-on-shutdown.json') })
      `, { 'alive-on-shutdown.json': marker })
      expect(result.exitCode, result.stderr).toBe(0)
      expect(extract(result)).toEqual({
        error: 'invalid alive session marker: expected non-empty session names', saved: marker,
      })
    }
  }, 60_000)

  test('alive marker read IO errors reach callers; shutdown writes stay best-effort (本地定型)', () => {
    const result = runFreshState(`
      mkdirSync(join(__dataDir, 'alive-on-shutdown.json'))
      const errors = []
      try { feishu.readAliveMarker() } catch (error) { errors.push(error.code) }
      let writeError = null
      try { feishu.writeAliveMarker(['a']) } catch (error) { writeError = String(error?.code ?? error) }
      __out({ errors, writeError })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    // boot 读取路径照抛(IO 故障不得被当成空列表);shutdown 写路径本地定型为
    // 尽力而为 —— 标记写失败只 log,不得让关机流程抛错(上游两路径都抛,已收窄)。
    expect(output.errors).toHaveLength(1)
    expect(typeof output.errors[0]).toBe('string')
    expect(output.writeError).toBeNull()
  }, 60_000)

  test('preserves DSH resume, off effort and native event checkpoints across reload', () => {
    const result = runFreshState(`
      feishu.loadSessionResumeMap()
      feishu.loadSessionModelMap()
      feishu.bindSessionResumeChecked('project', { provider: 'dsh', sessionId: 'dsh-second', cwd: '/tmp/project' })
      feishu.appendTurnAnchorChecked('project', {
        checkpoint: { provider: 'dsh', kind: 'event', id: '42', source: { provider: 'dsh', sessionId: 'dsh-second', cwd: '/tmp/project' } },
        preview: 'native input', ts: 100, writes: [],
      })
      feishu.loadSessionResumeMap()
      feishu.loadSessionTurnsMap()
      __out({ resume: feishu.getSessionResumeRef('project', 'dsh'), claude: feishu.getSessionResumeRef('project', 'claude'),
        model: feishu.getSessionModelSelection('project'), anchors: feishu.getTurnAnchors('project'), saved: __read('session-resume-map.json') })
    `, {
      'session-resume-map.json': { project: {
        dsh: { provider: 'dsh', sessionId: 'dsh-first', cwd: '/tmp/project' },
        claude: { provider: 'claude', sessionId: 'claude-original', cwd: '/tmp/project' },
      } },
      'session-model-map.json': { project: { provider: 'dsh', model: 'deepseek-v4-flash', effort: 'off', tokenSourceId: 'deepseek-harness' } },
    })
    expect(result.exitCode, result.stderr).toBe(0)
    const data = extract(result)
    expect(data.resume.sessionId).toBe('dsh-second')
    expect(data.claude.sessionId).toBe('claude-original')
    // tokenSourceId 在 feishu 侧 model-map 保留(与 session-temp slim routing 无关:
    // 那是 ConversationRouting 的字段裁剪,本表是持久化选择记录)。
    expect(data.model).toMatchObject({ provider: 'dsh', effort: 'off', tokenSourceId: 'deepseek-harness' })
    expect(data.anchors[0].checkpoint).toMatchObject({ provider: 'dsh', kind: 'event', id: '42' })
    expect(data.saved.project.dsh.sessionId).toBe('dsh-second')
  }, 60_000)

  test('preserves Antigravity resume refs and slug-encoded efforts across reload', () => {
    const result = runFreshState(`
      feishu.loadSessionResumeMap()
      feishu.loadSessionModelMap()
      feishu.bindSessionResumeChecked('project', { provider: 'agy', sessionId: 'agy-second', cwd: '/tmp/project' })
      feishu.loadSessionResumeMap()
      __out({ resume: feishu.getSessionResumeRef('project', 'agy'), codex: feishu.getSessionResumeRef('project', 'codex'),
        model: feishu.getSessionModelSelection('project'), other: feishu.getSessionModelSelection('other'),
        saved: __read('session-resume-map.json') })
    `, {
      'session-resume-map.json': { project: {
        agy: { provider: 'agy', sessionId: 'agy-first', cwd: '/tmp/project' },
        codex: { provider: 'codex', sessionId: 'codex-original', cwd: '/tmp/project' },
      } },
      'session-model-map.json': {
        project: { provider: 'agy', model: 'gemini-pro-orchestrator-neon', effort: 'default', tokenSourceId: 'agy' },
        other: { provider: 'agy', model: 'gemini-4-neon', effort: 'off', tokenSourceId: 'agy' },
      },
    })
    expect(result.exitCode, result.stderr).toBe(0)
    const data = extract(result)
    expect(data.resume).toEqual({ provider: 'agy', sessionId: 'agy-second', cwd: '/tmp/project' })
    expect(data.codex.sessionId).toBe('codex-original')
    expect(data.model).toEqual({ provider: 'agy', model: 'gemini-pro-orchestrator-neon', effort: 'default', tokenSourceId: 'agy' })
    // 不是 Antigravity 档位的 effort 不沿用。
    expect(data.other).toMatchObject({ provider: 'agy', model: 'gemini-4-neon', effort: null })
    expect(data.saved.project).toEqual({
      codex: { provider: 'codex', sessionId: 'codex-original', cwd: '/tmp/project' },
      agy: { provider: 'agy', sessionId: 'agy-second', cwd: '/tmp/project' },
    })
  }, 60_000)

  test('rejects invalid DSH fork anchors before touching a backend', () => {
    const source = { provider: 'dsh' as const, sessionId: 'native', cwd: '/tmp/project' }
    expect(() => validateConversationLaunch({ kind: 'fork', source,
      through: { provider: 'dsh', kind: 'event', id: '-1', source } }, 'dsh', '/tmp/project')).toThrow('non-negative')
  }, 60_000)

  test('loads V2 checkpoints with an unknown base and null legacy cwd', () => {
    const result = runFreshState(`
      feishu.loadSessionTurnsMap()
      __out({ base: feishu.getSessionBranchBase('project'), anchors: feishu.getTurnAnchors('project') })
    `, {
      'session-turns-map.json': {
        project: [
          {
            checkpoint: {
              provider: 'claude',
              kind: 'assistant-message',
              id: 'assistant-1',
              source: { provider: 'claude', sessionId: 'claude-session' },
            },
            preview: 'claude input',
            ts: 100,
            writes: [{ tool: 'Edit', path: '/tmp/a.ts', body: 'after' }],
          },
          {
            checkpoint: {
              provider: 'codex',
              kind: 'turn',
              id: 'turn-2',
              source: { provider: 'codex', sessionId: 'codex-thread' },
            },
            preview: 'codex input',
            ts: 200,
            writes: [],
          },
        ],
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      base: null,
      anchors: [
        {
          checkpoint: {
            provider: 'claude',
            kind: 'assistant-message',
            id: 'assistant-1',
            source: { provider: 'claude', sessionId: 'claude-session', cwd: null },
          },
          preview: 'claude input',
          ts: 100,
          writes: [{ tool: 'Edit', path: '/tmp/a.ts', body: 'after' }],
        },
        {
          checkpoint: {
            provider: 'codex',
            kind: 'turn',
            id: 'turn-2',
            source: { provider: 'codex', sessionId: 'codex-thread', cwd: null },
          },
          preview: 'codex input',
          ts: 200,
          writes: [],
        },
      ],
    })
  }, 60_000)

  test('migrates a whole legacy chain only for an unambiguous Claude-only resume key', () => {
    const result = runFreshState(`
      feishu.loadSessionResumeMap()
      feishu.loadSessionTurnsMap()
      __out({
        claude: feishu.getTurnAnchors('legacy-claude'),
        codex: feishu.getTurnAnchors('legacy-codex'),
        ambiguous: feishu.getTurnAnchors('legacy-ambiguous'),
      })
    `, {
      'session-resume-map.json': {
        'legacy-claude': { claude: 'different-current-session' },
        'legacy-codex': { codex: 'codex-current' },
        'legacy-ambiguous': { claude: 'shared-current', codex: 'shared-current' },
      },
      'session-turns-map.json': {
        'legacy-claude': [
          {
            uuid: 'assistant-old',
            sid: 'claude-ancestor',
            preview: 'old input',
            ts: 300,
            writes: [{ path: '/tmp/old.ts' }],
          },
          { uuid: 'assistant-older', sid: 'claude-other-ancestor', preview: 'older', ts: 301 },
          { uuid: 'missing-source', sid: '', preview: 'unsafe', ts: 301 },
          {
            checkpoint: {
              provider: 'codex',
              kind: 'assistant-message',
              id: 'not-a-turn',
              source: { provider: 'codex', sessionId: 'thread' },
            },
            uuid: 'must-not-fallback',
            sid: 'claude-session',
            ts: 302,
          },
        ],
        'legacy-codex': [{ uuid: 'agent-message-item', sid: 'codex-current', preview: 'unsafe', ts: 400 }],
        'legacy-ambiguous': [{ uuid: 'unknown-item', sid: 'shared-current', preview: 'unsafe', ts: 500 }],
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      claude: [
        {
          checkpoint: {
            provider: 'claude',
            kind: 'assistant-message',
            id: 'assistant-old',
            source: { provider: 'claude', sessionId: 'claude-ancestor', cwd: null },
          },
          preview: 'old input',
          ts: 300,
          writes: [{ tool: 'Write', path: '/tmp/old.ts', body: '' }],
        },
        {
          checkpoint: {
            provider: 'claude', kind: 'assistant-message', id: 'assistant-older',
            source: { provider: 'claude', sessionId: 'claude-other-ancestor', cwd: null },
          },
          preview: 'older', ts: 301, writes: [],
        },
      ],
      codex: [],
      ambiguous: [],
    })
    // Invalid persisted rows are rejected; ordinary logs must not reveal counts or IDs.
    expect(result.stderr).toContain('feishu malformed turn anchors rejected')
    expect(result.stderr).not.toContain('rejected 4')
  }, 60_000)

  test('round-trips explicit fresh and full-fork bases with absolute cwd', () => {
    const result = runFreshState(`
      const cwd = '/srv/lodestar/project'
      const first = {
        checkpoint: {
          provider: 'codex', kind: 'turn', id: 'turn-1',
          source: { provider: 'codex', sessionId: 'forked-thread', cwd },
        },
        preview: 'first', ts: 1, writes: [],
      }
      feishu.setSessionBranchBase('fresh', { kind: 'fresh' })
      feishu.replaceTurnAnchors('forked', [first], {
        kind: 'fork',
        source: { provider: 'codex', sessionId: 'source-thread', cwd },
      })
      feishu.replaceTurnAnchors('cleared', [first], { kind: 'fresh' })
      // 04-04 壳收账:clearTurnAnchors → replaceTurnAnchors 空表(断言意图零变:
      // 清空后 base 回 null、anchors 空、round-trip 不残留)。
      feishu.replaceTurnAnchors('cleared', [], null, null)
      feishu.loadSessionTurnsMap()
      __out({
        fresh: feishu.getSessionBranchBase('fresh'),
        fullFork: feishu.getSessionBranchBase('forked'),
        anchors: feishu.getTurnAnchors('forked'),
        cleared: {
          base: feishu.getSessionBranchBase('cleared'),
          anchors: feishu.getTurnAnchors('cleared'),
        },
        persisted: __read('session-turns-map.json'),
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.fresh).toEqual({ kind: 'fresh' })
    expect(output.fullFork).toEqual({
      kind: 'fork',
      source: { provider: 'codex', sessionId: 'source-thread', cwd: '/srv/lodestar/project' },
    })
    expect(output.anchors[0].checkpoint.source.cwd).toBe('/srv/lodestar/project')
    expect(output.cleared).toEqual({ base: null, anchors: [] })
    // base=null(cleared 会话已整体删除)与 {kind:'fresh'} 显式基线是两种语义:
    // null 绝不当 fresh,fresh 必须显式持久化。
    expect(output.persisted).toEqual({
      fresh: { base: { kind: 'fresh' }, anchors: [] },
      forked: { base: output.fullFork, anchors: output.anchors },
    })
  }, 60_000)

  test('advances the branch base through the discarded checkpoint at 201 anchors', () => {
    const result = runFreshState(`
      const cwd = '/srv/lodestar/project'
      feishu.setSessionBranchBase('project', { kind: 'fresh' })
      for (let i = 1; i <= 201; i++) {
        feishu.appendTurnAnchorChecked('project', {
          checkpoint: {
            provider: 'codex', kind: 'turn', id: 'turn-' + i,
            source: { provider: 'codex', sessionId: 'thread-1', cwd },
          },
          preview: 'input-' + i,
          ts: i,
          writes: [],
        })
      }
      __out({
        base: feishu.getSessionBranchBase('project'),
        anchors: feishu.getTurnAnchors('project'),
        persisted: __read('session-turns-map.json').project,
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.anchors).toHaveLength(200)
    expect(output.anchors[0].checkpoint.id).toBe('turn-2')
    expect(output.anchors[199].checkpoint.id).toBe('turn-201')
    expect(output.base).toEqual({
      kind: 'fork',
      source: {
        provider: 'codex', sessionId: 'thread-1', cwd: '/srv/lodestar/project',
      },
      through: {
        provider: 'codex', kind: 'turn', id: 'turn-1',
        source: {
          provider: 'codex', sessionId: 'thread-1', cwd: '/srv/lodestar/project',
        },
      },
    })
    expect(output.persisted).toEqual({ base: output.base, anchors: output.anchors })
  }, 60_000)

  test('round-trips and clears a durable pending Claude fork without losing branch state', () => {
    const result = runFreshState(`
      const launch = {
        kind: 'fork',
        source: {
          provider: 'claude', sessionId: 'source-session', cwd: '/srv/lodestar/project',
        },
      }
      const pending = { launch, previousSessionId: 'previous-session' }
      feishu.replaceTurnAnchors('project', [], launch, pending)
      feishu.loadSessionTurnsMap()
      const loaded = feishu.getPendingConversationLaunch('project')
      feishu.setPendingConversationLaunchChecked('project', null)
      __out({
        loaded,
        base: feishu.getSessionBranchBase('project'),
        anchors: feishu.getTurnAnchors('project'),
        persisted: __read('session-turns-map.json').project,
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      loaded: {
        launch: {
          kind: 'fork',
          source: {
            provider: 'claude', sessionId: 'source-session', cwd: '/srv/lodestar/project',
          },
        },
        previousSessionId: 'previous-session',
      },
      base: {
        kind: 'fork',
        source: {
          provider: 'claude', sessionId: 'source-session', cwd: '/srv/lodestar/project',
        },
      },
      anchors: [],
      persisted: {
        base: {
          kind: 'fork',
          source: {
            provider: 'claude', sessionId: 'source-session', cwd: '/srv/lodestar/project',
          },
        },
        anchors: [],
      },
    })
  }, 60_000)

  test('rejects a persisted pending fork without an authoritative cwd', () => {
    const result = runFreshState(`
      feishu.loadSessionTurnsMap()
      __out({ pending: feishu.getPendingConversationLaunch('unsafe'), anchors: feishu.getTurnAnchors('unsafe') })
    `, {
      'session-turns-map.json': {
        unsafe: {
          base: null,
          anchors: [],
          pendingLaunch: {
            launch: {
              kind: 'fork',
              source: { provider: 'claude', sessionId: 'source-session', cwd: null },
            },
            previousSessionId: null,
          },
        },
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({ pending: null, anchors: [] })
    expect(result.stderr).toContain('feishu malformed turn anchors rejected')
    expect(result.stderr).not.toMatch(/unsafe|source-session|rejected 1/)
  }, 60_000)

  test('append and ordinary replace preserve pending; explicit null consumes it', () => {
    const result = runFreshState(`
      const launch = {
        kind: 'fork',
        source: {
          provider: 'claude', sessionId: 'source-session', cwd: '/srv/lodestar/project',
        },
      }
      const pending = { launch, previousSessionId: 'previous-session' }
      feishu.replaceTurnAnchors('project', [], launch, pending)
      feishu.appendTurnAnchorChecked('project', {
        checkpoint: {
          provider: 'claude', kind: 'assistant-message', id: 'assistant-1',
          source: {
            provider: 'claude', sessionId: 'materialized-session', cwd: '/srv/lodestar/project',
          },
        },
        preview: 'first input', ts: 1, writes: [],
      })
      const afterAppend = feishu.getPendingConversationLaunch('project')
      feishu.replaceTurnAnchors('project', feishu.getTurnAnchors('project'), launch)
      const afterReplace = feishu.getPendingConversationLaunch('project')
      feishu.replaceTurnAnchors('project', feishu.getTurnAnchors('project'), launch, null)
      __out({
        afterAppend,
        afterReplace,
        afterExplicitClear: feishu.getPendingConversationLaunch('project'),
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.afterAppend).toEqual(output.afterReplace)
    expect(output.afterAppend.previousSessionId).toBe('previous-session')
    expect(output.afterExplicitClear).toBeNull()
  }, 60_000)

  test('checked pending write failure restores the prior in-memory marker', () => {
    const result = runFreshState(`
      const launch = {
        kind: 'fork',
        source: {
          provider: 'claude', sessionId: 'source-session', cwd: '/srv/lodestar/project',
        },
      }
      const pending = { launch, previousSessionId: 'previous-session' }
      feishu.setPendingConversationLaunchChecked('project', pending)
      const statePath = join(__dataDir, 'session-turns-map.json')
      rmSync(statePath)
      mkdirSync(statePath)
      let error = ''
      try { feishu.setPendingConversationLaunchChecked('project', null) }
      catch (cause) { error = String(cause?.message ?? cause) }
      __out({ error, pending: feishu.getPendingConversationLaunch('project') })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.error).not.toBe('')
    expect(output.pending.previousSessionId).toBe('previous-session')
    expect(output.pending.launch.source.sessionId).toBe('source-session')
  }, 60_000)

  test('checked append/replace write failure rolls back memory to the pre-write snapshot', () => {
    const result = runFreshState(`
      const cwd = '/srv/lodestar/project'
      const anchor = id => ({
        checkpoint: {
          provider: 'codex', kind: 'turn', id,
          source: { provider: 'codex', sessionId: 'thread-1', cwd },
        },
        preview: 'input-' + id, ts: 1, writes: [],
      })
      feishu.appendTurnAnchorChecked('project', anchor('turn-1'))
      const statePath = join(__dataDir, 'session-turns-map.json')
      rmSync(statePath)
      mkdirSync(statePath)
      let appendError = ''
      try { feishu.appendTurnAnchorChecked('project', anchor('turn-2')) }
      catch (cause) { appendError = String(cause?.message ?? cause) }
      const afterAppendFailure = feishu.getTurnAnchors('project')
      let replaceError = ''
      try { feishu.replaceTurnAnchors('project', [], null, null) }
      catch (cause) { replaceError = String(cause?.message ?? cause) }
      __out({
        appendError,
        replaceError,
        anchors: feishu.getTurnAnchors('project'),
        afterAppendFailure,
        base: feishu.getSessionBranchBase('project'),
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.appendError).not.toBe('')
    expect(output.replaceError).not.toBe('')
    // 内存 === 写前快照(非仅断言 throw):失败的 append/replace 不残留、不丢失
    expect(output.afterAppendFailure.map((a: any) => a.checkpoint.id)).toEqual(['turn-1'])
    expect(output.anchors.map((a: any) => a.checkpoint.id)).toEqual(['turn-1'])
    expect(output.base).toBeNull()
  }, 60_000)

  test('getTurnAnchors returns pure V4; extra uuid/sid stay out of the persisted state', () => {
    // 04-07 删读投影:getTurnAnchors 返回纯 {checkpoint,preview,ts,writes}。
    // truncateTurnAnchors 过渡壳已随 04-06 删除,截断经 replaceTurnAnchors 原子换——
    // 回流写入口仍被 canonicalTurnAnchor 剥除额外字段。
    const result = runFreshState(`
      feishu.appendTurnAnchorChecked('project', {
        checkpoint: {
          provider: 'claude', kind: 'assistant-message', id: 'assistant-1',
          source: { provider: 'claude', sessionId: 'claude-sid', cwd: null },
        },
        preview: 'first', ts: 1, writes: [],
      })
      feishu.appendTurnAnchorChecked('project', {
        checkpoint: {
          provider: 'claude', kind: 'assistant-message', id: 'assistant-2',
          source: { provider: 'claude', sessionId: 'claude-sid', cwd: null },
        },
        preview: 'second', ts: 2,
        writes: [{ tool: 'Edit', path: '/tmp/x.ts', body: 'b' }],
      })
      feishu.replaceTurnAnchors(
        'project',
        feishu.getTurnAnchors('project').slice(0, 1),
        feishu.getSessionBranchBase('project'),
      )
      __out({
        anchors: feishu.getTurnAnchors('project'),
        base: feishu.getSessionBranchBase('project'),
        persisted: __read('session-turns-map.json').project,
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.anchors).toEqual([
      {
        checkpoint: {
          provider: 'claude', kind: 'assistant-message', id: 'assistant-1',
          source: { provider: 'claude', sessionId: 'claude-sid', cwd: null },
        },
        preview: 'first', ts: 1, writes: [],
      },
    ])
    expect(output.base).toBeNull()
    expect(output.persisted.anchors).toHaveLength(1)
    expect(output.persisted.anchors[0]).not.toHaveProperty('uuid')
    expect(output.persisted.anchors[0]).not.toHaveProperty('sid')
    expect(output.persisted.anchors[0].checkpoint.id).toBe('assistant-1')
  }, 60_000)
})

describe('session conversation state cleanup', () => {
  test('round-trips provider conversation refs with their absolute cwd', () => {
    const result = runFreshState(`
      feishu.bindSessionResume('project', {
        provider: 'codex', sessionId: 'codex-thread', cwd: '/srv/codex-project',
      })
      feishu.bindSessionResumeChecked('project', 'claude-session', 'claude', '/srv/claude-project')
      feishu.loadSessionResumeMap()
      __out({
        codexId: feishu.getSessionResume('project', 'codex'),
        claudeId: feishu.getSessionResume('project', 'claude'),
        codexRef: feishu.getSessionResumeRef('project', 'codex'),
        claudeRef: feishu.getSessionResumeRef('project', 'claude'),
        persisted: __read('session-resume-map.json'),
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      codexId: 'codex-thread',
      claudeId: 'claude-session',
      codexRef: {
        provider: 'codex', sessionId: 'codex-thread', cwd: '/srv/codex-project',
      },
      claudeRef: {
        provider: 'claude', sessionId: 'claude-session', cwd: '/srv/claude-project',
      },
      persisted: {
        project: {
          codex: {
            provider: 'codex', sessionId: 'codex-thread', cwd: '/srv/codex-project',
          },
          claude: {
            provider: 'claude', sessionId: 'claude-session', cwd: '/srv/claude-project',
          },
        },
      },
    })
  }, 60_000)

  test('round-trips a dsh resume ref and a numeric-event dsh checkpoint (上游 722e45a)', () => {
    const result = runFreshState(`
      const cwd = '/srv/dsh-project'
      feishu.bindSessionResume('project', {
        provider: 'dsh', sessionId: 'dsh-session-1', cwd,
      })
      feishu.replaceTurnAnchors('project', [{
        checkpoint: {
          provider: 'dsh', kind: 'event', id: '42',
          source: { provider: 'dsh', sessionId: 'dsh-session-1', cwd },
        },
        preview: 'native turn', ts: 1, writes: [],
      }], { kind: 'fresh' })
      feishu.loadSessionResumeMap()
      feishu.loadSessionTurnsMap()
      __out({
        dshId: feishu.getSessionResume('project', 'dsh'),
        dshRef: feishu.getSessionResumeRef('project', 'dsh'),
        anchors: feishu.getTurnAnchors('project'),
        resumeMap: __read('session-resume-map.json'),
        turnsMap: __read('session-turns-map.json'),
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.dshId).toBe('dsh-session-1')
    expect(output.dshRef).toEqual({
      provider: 'dsh', sessionId: 'dsh-session-1', cwd: '/srv/dsh-project',
    })
    expect(output.anchors).toHaveLength(1)
    expect(output.anchors[0].checkpoint).toEqual({
      provider: 'dsh', kind: 'event', id: '42',
      source: { provider: 'dsh', sessionId: 'dsh-session-1', cwd: '/srv/dsh-project' },
    })
    expect(output.resumeMap.project.dsh).toEqual({
      provider: 'dsh', sessionId: 'dsh-session-1', cwd: '/srv/dsh-project',
    })
    expect(output.turnsMap.project.anchors).toHaveLength(1)
  }, 60_000)

  test('rejects dsh checkpoints with a non-numeric event id (T-03-14)', () => {
    const result = runFreshState(`
      feishu.replaceTurnAnchors('project', [{
        checkpoint: {
          provider: 'dsh', kind: 'event', id: 'evt-1',
          source: { provider: 'dsh', sessionId: 'dsh-session-1', cwd: '/srv/dsh-project' },
        },
        preview: 'bad', ts: 1, writes: [],
      }])
      feishu.loadSessionTurnsMap()
      __out({ anchors: feishu.getTurnAnchors('project') })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result).anchors).toEqual([])
  }, 60_000)

  test('rejects new resume bindings without an absolute cwd', () => {
    const result = runFreshState(`
      const errors = []
      for (const bind of [
        () => feishu.bindSessionResume('missing', {
          provider: 'codex', sessionId: 'thread', cwd: null,
        }),
        () => feishu.bindSessionResumeChecked('missing-checked', {
          provider: 'codex', sessionId: 'thread', cwd: null,
        }),
        () => feishu.bindSessionResumeChecked('relative', 'session', 'claude', 'relative/project'),
      ]) {
        try { bind() } catch (error) { errors.push(String(error?.message ?? error)) }
      }
      __out({
        errors,
        missing: feishu.getSessionResumeRef('missing', 'codex'),
        missingChecked: feishu.getSessionResumeRef('missing-checked', 'codex'),
        relative: feishu.getSessionResumeRef('relative', 'claude'),
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      // 本地 legacy 通道(bindSessionResume ref 形态)与上游 checked 通道
      // 同一个 fail-closed 文案;两边用例并集。
      errors: [
        'cannot bind a conversation without an absolute cwd: null',
        'cannot bind a conversation without an absolute cwd: null',
        'cannot bind a conversation without an absolute cwd: relative/project',
      ],
      missing: null,
      missingChecked: null,
      relative: null,
    })
  }, 60_000)

  test('keeps the legacy 3-arg string signature working with a null cwd (zero-change call sites)', () => {
    // 本地兼容通道(翻译表 #7):session.ts bindSessionResume(name, id, provider)
    // 不带 cwd —— 内部升 ConversationRef{cwd:null},不得按上游 fail-closed 抛错。
    const result = runFreshState(`
      feishu.bindSessionResume('project', 'codex-thread', 'codex')
      __out({
        ref: feishu.getSessionResumeRef('project', 'codex'),
        persisted: __read('session-resume-map.json'),
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      ref: { provider: 'codex', sessionId: 'codex-thread', cwd: null },
      persisted: {
        project: { codex: { provider: 'codex', sessionId: 'codex-thread', cwd: null } },
      },
    })
  }, 60_000)

  test('keeps legacy resume compatibility and clears only the requested provider', () => {
    const result = runFreshState(`
      feishu.loadSessionResumeMap()
      const legacyCodex = feishu.getSessionResume('legacy')
      const legacyClaude = feishu.getSessionResume('legacy-claude', 'claude')
      const legacyRef = feishu.getSessionResumeRef('legacy-ref', 'codex')
      feishu.clearSessionResume('target', 'codex')
      __out({
        legacyCodex,
        legacyClaude,
        legacyRef,
        legacyCodexRef: feishu.getSessionResumeRef('legacy'),
        legacyClaudeRef: feishu.getSessionResumeRef('legacy-claude', 'claude'),
        targetCodex: feishu.getSessionResume('target', 'codex'),
        targetClaude: feishu.getSessionResume('target', 'claude'),
        targetClaudeRef: feishu.getSessionResumeRef('target', 'claude'),
        persisted: __read('session-resume-map.json'),
      })
    `, {
      'session-resume-map.json': {
        legacy: 'old-codex-thread',
        'legacy-claude': { provider: 'claude', session_id: 'old-claude-session' },
        'legacy-ref': { provider: 'codex', sessionId: 'old-ref-thread' },
        target: { codex: 'target-thread', claude: 'target-session' },
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      legacyCodex: 'old-codex-thread',
      legacyClaude: 'old-claude-session',
      legacyCodexRef: {
        provider: 'codex', sessionId: 'old-codex-thread', cwd: null,
      },
      legacyClaudeRef: {
        provider: 'claude', sessionId: 'old-claude-session', cwd: null,
      },
      legacyRef: {
        provider: 'codex', sessionId: 'old-ref-thread', cwd: null,
      },
      targetCodex: null,
      targetClaude: 'target-session',
      targetClaudeRef: {
        provider: 'claude', sessionId: 'target-session', cwd: null,
      },
      persisted: {
        legacy: {
          codex: { provider: 'codex', sessionId: 'old-codex-thread', cwd: null },
        },
        'legacy-claude': {
          claude: { provider: 'claude', sessionId: 'old-claude-session', cwd: null },
        },
        'legacy-ref': {
          codex: { provider: 'codex', sessionId: 'old-ref-thread', cwd: null },
        },
        target: {
          claude: { provider: 'claude', sessionId: 'target-session', cwd: null },
        },
      },
    })
  }, 60_000)

  test('clearing one provider keeps a co-bound dsh ref (清 codex/claude 不连带删除 dsh)', () => {
    const result = runFreshState(`
      const cwd = '/srv/dsh-project'
      feishu.bindSessionResume('checked', { provider: 'codex', sessionId: 'codex-thread', cwd })
      feishu.bindSessionResume('checked', { provider: 'dsh', sessionId: 'dsh-session-1', cwd })
      feishu.clearSessionResumeChecked('checked', 'codex')
      feishu.bindSessionResume('plain', { provider: 'dsh', sessionId: 'dsh-session-2', cwd })
      feishu.bindSessionResume('plain', 'claude-session', 'claude', cwd)
      feishu.clearSessionResume('plain', 'claude')
      __out({
        checkedDsh: feishu.getSessionResumeRef('checked', 'dsh'),
        checkedCodex: feishu.getSessionResumeRef('checked', 'codex'),
        plainDsh: feishu.getSessionResumeRef('plain', 'dsh'),
        plainClaude: feishu.getSessionResumeRef('plain', 'claude'),
        persisted: __read('session-resume-map.json'),
      })
    `)

    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      checkedDsh: { provider: 'dsh', sessionId: 'dsh-session-1', cwd: '/srv/dsh-project' },
      checkedCodex: null,
      plainDsh: { provider: 'dsh', sessionId: 'dsh-session-2', cwd: '/srv/dsh-project' },
      plainClaude: null,
      persisted: {
        checked: { dsh: { provider: 'dsh', sessionId: 'dsh-session-1', cwd: '/srv/dsh-project' } },
        plain: { dsh: { provider: 'dsh', sessionId: 'dsh-session-2', cwd: '/srv/dsh-project' } },
      },
    })
  }, 60_000)

  test('clearing one provider keeps a DSH-only remainder in memory and on disk', () => {
    const result = runFreshState(`
      feishu.loadSessionResumeMap()
      feishu.clearSessionResumeChecked('target', 'codex')
      const afterCodex = feishu.getSessionResumeRef('target', 'dsh')
      const persistedAfterCodex = __read('session-resume-map.json')
      feishu.clearSessionResumeChecked('target', 'dsh')
      __out({
        afterCodex,
        persistedAfterCodex,
        afterDsh: feishu.getSessionResumeRef('target', 'dsh'),
        persistedAfterDsh: __read('session-resume-map.json'),
      })
    `, {
      'session-resume-map.json': {
        target: {
          codex: { provider: 'codex', sessionId: 'target-thread', cwd: '/srv/target' },
          dsh: { provider: 'dsh', sessionId: 'target-dsh', cwd: '/srv/target' },
        },
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    const dsh = { provider: 'dsh', sessionId: 'target-dsh', cwd: '/srv/target' }
    expect(extract(result)).toEqual({
      afterCodex: dsh,
      persistedAfterCodex: { target: { dsh } },
      afterDsh: null,
      persistedAfterDsh: {},
    })
  }, 60_000)

  test('checked resume cleanup restores the full ref when persistence fails', () => {
    const result = runFreshState(`
      feishu.loadSessionResumeMap()
      const resumeFile = join(__dataDir, 'session-resume-map.json')
      rmSync(resumeFile)
      mkdirSync(resumeFile)
      let error = null
      try { feishu.clearSessionResumeChecked('target', 'codex') }
      catch (caught) { error = String(caught?.message ?? caught) }
      __out({ error, restored: feishu.getSessionResumeRef('target', 'codex') })
    `, {
      'session-resume-map.json': {
        target: {
          codex: {
            provider: 'codex', sessionId: 'target-thread', cwd: '/srv/target',
          },
        },
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.error).toBeString()
    expect(output.error.length).toBeGreaterThan(0)
    expect(output.restored).toEqual({
      provider: 'codex', sessionId: 'target-thread', cwd: '/srv/target',
    })
  }, 60_000)

  test('permanent cleanup also removes the conversation activity timestamp', () => {
    const result = runFreshState(`
      feishu.loadSessionChatMap()
      feishu.loadSessionResumeMap()
      feishu.loadSessionModelMap()
      feishu.loadSessionTurnsMap()
      feishu.clearSessionConversationState('target')
      __out({
        chat: __read('session-chat-map.json'),
        activity: __read('session-activity.json'),
      })
    `, {
      'session-chat-map.json': { target: 'oc_target', keep: 'oc_keep' },
      'session-activity.json': { version: 1, chats: { oc_target: 123, oc_keep: 456 } },
    })
    expect(result.exitCode, result.stderr).toBe(0)
    expect(extract(result)).toEqual({
      chat: { keep: 'oc_keep' },
      activity: { version: 1, chats: { oc_keep: 456 } },
    })
  }, 60_000)

  test('permanent cleanup removes exact session resume, model and turns only', () => {
    const result = runFreshState(`
      feishu.loadSessionResumeMap()
      feishu.loadSessionModelMap()
      feishu.loadSessionTurnsMap()
      feishu.clearSessionConversationState('target')
      __out({
        target: {
          codex: feishu.getSessionResume('target', 'codex'),
          claude: feishu.getSessionResume('target', 'claude'),
          model: feishu.getSessionModelSelection('target'),
          turns: feishu.getTurnAnchors('target'),
        },
        keep: {
          resume: feishu.getSessionResume('keep', 'codex'),
          model: feishu.getSessionModelSelection('keep'),
          turns: feishu.getTurnAnchors('keep'),
        },
        persisted: {
          resume: __read('session-resume-map.json'),
          model: __read('session-model-map.json'),
          turns: __read('session-turns-map.json'),
        },
      })
    `, {
      'session-resume-map.json': {
        target: { codex: 'target-thread', claude: 'target-session' },
        keep: { codex: 'keep-thread' },
      },
      'session-model-map.json': {
        target: { provider: 'codex', model: 'gpt-5.6-sol', effort: 'high' },
        keep: { provider: 'codex', model: 'gpt-5.5', effort: 'medium' },
      },
      'session-turns-map.json': {
        target: [{
          checkpoint: {
            provider: 'codex', kind: 'turn', id: 'target-turn',
            source: { provider: 'codex', sessionId: 'target-thread' },
          },
          preview: 'target', ts: 1, writes: [],
        }],
        keep: [{
          checkpoint: {
            provider: 'codex', kind: 'turn', id: 'keep-turn',
            source: { provider: 'codex', sessionId: 'keep-thread' },
          },
          preview: 'keep', ts: 2, writes: [],
        }],
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.target).toEqual({ codex: null, claude: null, model: null, turns: [] })
    expect(output.keep.resume).toBe('keep-thread')
    expect(output.keep.model).toEqual({ provider: 'codex', model: 'gpt-5.5', effort: 'medium' })
    expect(output.keep.turns).toHaveLength(1)
    expect(output.persisted.resume).toEqual({
      keep: {
        codex: { provider: 'codex', sessionId: 'keep-thread', cwd: null },
      },
    })
    expect(output.persisted.model).toEqual({
      keep: { provider: 'codex', model: 'gpt-5.5', effort: 'medium' },
    })
    expect(output.persisted.turns).toEqual({
      keep: { base: null, anchors: output.keep.turns },
    })
  }, 60_000)

  test('normalizes a dsh model-map entry with isDshReasoningEffort (上游 722e45a)', () => {
    const result = runFreshState(`
      feishu.loadSessionModelMap()
      __out({
        valid: feishu.getSessionModelSelection('valid-dsh'),
        invalid: feishu.getSessionModelSelection('invalid-dsh'),
        claudeRouted: feishu.getSessionModelSelection('claude-route'),
      })
    `, {
      'session-model-map.json': {
        'valid-dsh': { provider: 'dsh', model: 'deepseek-v4-pro', effort: 'off' },
        'invalid-dsh': { provider: 'dsh', model: 'deepseek-v4-pro', effort: 'ultra' },
        'claude-route': { provider: 'claude', model: 'claude:glm-4.6', effort: 'max' },
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.valid).toEqual({ provider: 'dsh', model: 'deepseek-v4-pro', effort: 'off' })
    // dsh 档位按 7 档原生词表(off/minimal/low/medium/high/xhigh/max,上游 722e45a)
    // 硬校验,词表外落 null,不静默借用 Codex/Claude 的枚举。
    expect(output.invalid).toEqual({ provider: 'dsh', model: 'deepseek-v4-pro', effort: null })
    expect(output.claudeRouted).toEqual({ provider: 'claude', model: 'claude:glm-4.6', effort: 'max' })
  }, 60_000)

  test('mid-transaction persistence failure restores every map and raises an AggregateError', () => {
    // 五 map 事务清理中途失败(turns 文件被换成目录 → 第 4 个 save 抛):
    // 全量恢复内存 + AggregateError(原始错误 + 恢复期再失败)——不得留下
    // "部分 map 已删、部分还在"的撕裂状态。
    const result = runFreshState(`
      const name = 'target*0821-1337'
      feishu.loadSessionResumeMap()
      feishu.loadSessionModelMap()
      feishu.loadSessionTurnsMap()
      feishu.loadTempSessionLeases()
      const turnsFile = join(__dataDir, 'session-turns-map.json')
      rmSync(turnsFile)
      mkdirSync(turnsFile)
      let error = null
      try { feishu.clearSessionConversationState(name) }
      catch (caught) {
        error = {
          isAggregate: caught instanceof AggregateError,
          message: String(caught?.message ?? caught),
        }
      }
      __out({
        error,
        resume: feishu.getSessionResume(name, 'codex'),
        model: feishu.getSessionModelSelection(name),
        turns: feishu.getTurnAnchors(name).map(a => a.checkpoint.id),
        lease: feishu.hasTempSessionLease(name, 'oc_lease'),
      })
    `, {
      'session-resume-map.json': { 'target*0821-1337': { codex: 'target-thread' } },
      'session-model-map.json': { 'target*0821-1337': { provider: 'codex', model: 'gpt-5.6-sol', effort: 'high' } },
      'session-turns-map.json': {
        'target*0821-1337': [{
          checkpoint: {
            provider: 'codex', kind: 'turn', id: 'target-turn',
            source: { provider: 'codex', sessionId: 'target-thread' },
          },
          preview: 'target', ts: 1, writes: [],
        }],
      },
      'temp-session-leases.json': {
        oc_lease: { sessionName: 'target*0821-1337', chatId: 'oc_lease', createdAt: 1 },
      },
    })

    expect(result.exitCode, result.stderr).toBe(0)
    const output = extract(result)
    expect(output.error).not.toBeNull()
    expect(output.error.isAggregate).toBe(true)
    expect(output.error.message).toContain('failed to clear and restore conversation state')
    // 内存五 map 全量恢复(含删除面内的 lease)
    expect(output.resume).toBe('target-thread')
    expect(output.model).toEqual({ provider: 'codex', model: 'gpt-5.6-sol', effort: 'high' })
    expect(output.turns).toEqual(['target-turn'])
    expect(output.lease).toBe(true)
  }, 60_000)
})

describe('conversation cwd validation', () => {
  test('fails closed for missing or mismatched source cwd when a target cwd is expected', () => {
    const legacy = {
      kind: 'resume' as const,
      source: { provider: 'codex' as const, sessionId: 'thread', cwd: null },
    }
    expect(() => validateConversationLaunch(legacy, 'codex', '/srv/project')).toThrow('source cwd is missing')

    const mismatched = {
      kind: 'resume' as const,
      source: { provider: 'codex' as const, sessionId: 'thread', cwd: '/srv/other' },
    }
    expect(() => validateConversationLaunch(mismatched, 'codex', '/srv/project')).toThrow('cwd mismatch')

    expect(() => validateConversationLaunch({
      kind: 'resume',
      source: { provider: 'codex', sessionId: 'thread', cwd: '/srv/project' },
    }, 'codex', '/srv/project')).not.toThrow()
  }, 60_000)
})
