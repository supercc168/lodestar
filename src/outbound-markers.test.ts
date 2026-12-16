import { describe, expect, test } from 'bun:test'
import { existsSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { extractAskUsrMarkers, extractSendMarkerPaths, isLodestarConfigFile, normalizeOutboundPath, scanSendMarkerPaths, sendMarkerTail, stripAskUsrMarkers } from './outbound-markers'
import { CONFIG_FILE } from './paths'
describe('outbound send markers', () => {
  test('timer flush waits for a marker split at any character and forgets an incomplete line', () => {
    let tail = ''
    for (const character of '[[send: /tmp/report[1].pdf]') {
      tail = sendMarkerTail(tail + character)
      expect(tail).not.toBe('')
      expect(tail.length).toBeLessThanOrEqual(8)
    }
    expect(sendMarkerTail(tail + ']')).toBe('')
    expect(sendMarkerTail(tail + '\nnext')).toBe('')
    expect(sendMarkerTail('first [[send: /a]] then [[se')).toBe('[[se')
    expect(sendMarkerTail('[[ordinary]]')).toBe('')
  })

  test('extracts paths that contain square brackets', () => {
    const text = '[[send: /home/leviyuan/mmo[avatar]/client/assets/avatar_demo/avatar_contact_sheet.png]]'

    expect(extractSendMarkerPaths(text)).toEqual([
      '/home/leviyuan/mmo[avatar]/client/assets/avatar_demo/avatar_contact_sheet.png',
    ])
  })

  test('extracts multiple markers and trims marker padding', () => {
    const text = [
      'first [[send:  /tmp/a.png  ]]',
      'second [[send: /tmp/out[1].jpg]]',
    ].join('\n')

    expect(extractSendMarkerPaths(text)).toEqual([
      '/tmp/a.png',
      '/tmp/out[1].jpg',
    ])
  })

  test('does not match markers split across lines', () => {
    expect(extractSendMarkerPaths('[[send: /tmp/a.png\n]]')).toEqual([])
  })

  test('trims tabs and spaces around the path and ignores empty markers', () => {
    expect(extractSendMarkerPaths('[[send:\t /tmp/a b.png \t]] [[send:   ]] [[send:/tmp/c.png]]')).toEqual([
      '/tmp/a b.png',
      '/tmp/c.png',
    ])
  })

  test('an unterminated marker followed by blanks is scanned in linear time', () => {
    // Runs on the whole accumulated reply for every streamed delta. The former pattern
    // needed over ten seconds for a few thousand blanks and froze the daemon.
    const text = `x [[send:${' '.repeat(200_000)}\nrest [[send: /tmp/after.png]]`
    const started = performance.now()
    expect(extractSendMarkerPaths(text)).toEqual(['/tmp/after.png'])
    expect(performance.now() - started).toBeLessThan(500)
  })

  test('a line of many unterminated markers is scanned in linear time', () => {
    // The lazy regex rescanned the rest of the line for each marker: 140 KB took over a second.
    const text = `${'[[send:'.repeat(20_000)}\n[[send: /tmp/after.png]]`
    const started = performance.now()
    expect(extractSendMarkerPaths(text)).toEqual(['/tmp/after.png'])
    expect(performance.now() - started).toBeLessThan(500)
  })

  test('matches exactly what the original regex matched', () => {
    let seed = 7
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31
    const tokens = ['[[send:', ']]', ']', '[', '\n', ' ', 'a', '[[', 'send:', '\t']
    for (let i = 0; i < 20_000; i++) {
      const text = Array.from({ length: 1 + Math.floor(random() * 14) }, () => tokens[Math.floor(random() * tokens.length)]).join('')
      const expected = [...text.matchAll(/\[\[send:([^\n]*?)\]\]/g)].map(match => match[1]!.trim()).filter(Boolean)
      expect(extractSendMarkerPaths(text)).toEqual(expected)
    }
  })

  test('incrementally scans streamed deltas, firing immediately on closing ]] without re-emitting earlier markers', () => {
    const chunks = [
      'Here is your code:\n[[send: /tmp/card-share-qr',
      '.png]',
      ']',
      '\nBackground watcher still running...\n[[send: /tmp/unclosed',
      '\nNext file: [[send: /tmp/out[2].png]] trailing',
    ]
    let acc = ''
    let offset = 0
    const seenPerChunk: string[][] = []
    for (const chunk of chunks) {
      acc += chunk
      const res = scanSendMarkerPaths(acc, offset)
      offset = res.nextOffset
      seenPerChunk.push(res.paths)
    }
    expect(seenPerChunk).toEqual([
      [],
      [],
      ['/tmp/card-share-qr.png'],
      [],
      ['/tmp/out[2].png'],
    ])
  })

  test('incremental chunk scanning matches full extraction across arbitrary chunk splits', () => {
    let seed = 42
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31
    const tokens = ['[[send:', ']]', ']', '[', '\n', ' ', 'a', '/tmp/q.png', '[[', 'send:', '\t']
    for (let i = 0; i < 5_000; i++) {
      const full = Array.from({ length: 1 + Math.floor(random() * 16) }, () => tokens[Math.floor(random() * tokens.length)]).join('')
      let acc = ''
      let offset = 0
      const incremental: string[] = []
      for (let pos = 0; pos < full.length;) {
        const step = 1 + Math.floor(random() * 5)
        acc += full.slice(pos, pos + step)
        pos += step
        const res = scanSendMarkerPaths(acc, offset)
        offset = res.nextOffset
        incremental.push(...res.paths)
      }
      expect(incremental).toEqual(extractSendMarkerPaths(full))
    }
  })
})

describe('host askusr markers', () => {
  test('extracts askusr payloads as raw marker and payload text', () => {
    const text = 'before [[askusr: {"question":"A?","options":[{"label":"Yes"}]}]] after'

    expect(extractAskUsrMarkers(text)).toEqual([
      {
        raw: '[[askusr: {"question":"A?","options":[{"label":"Yes"}]}]]',
        payload: '{"question":"A?","options":[{"label":"Yes"}]}',
      },
    ])
  })

  test('strips askusr markers without touching surrounding text', () => {
    const text = 'a [[askusr: {"question":"A?"}]] b'

    expect(stripAskUsrMarkers(text, '[ASK]')).toBe('a [ASK] b')
  })

  test('does not match askusr markers split across lines', () => {
    expect(extractAskUsrMarkers('[[askusr: {"question":"A?"}\n]]')).toEqual([])
  })

  test('tolerates a missing final closing bracket', () => {
    // 模型常输出 `[[askusr: {...]}]`（只关一层），旧正则要求 `]]` 会整段失败。
    const text = 'before [[askusr: {"questions":[{"question":"Pick?","options":["A","B"]}]}]] after'
    // 上面是正确形态；下面故意少一个 ]
    const broken = 'before [[askusr: {"questions":[{"question":"Pick?","options":["A","B"]}]}] after'

    expect(extractAskUsrMarkers(text)).toHaveLength(1)
    expect(extractAskUsrMarkers(broken)).toEqual([
      {
        raw: '[[askusr: {"questions":[{"question":"Pick?","options":["A","B"]}]}]',
        payload: '{"questions":[{"question":"Pick?","options":["A","B"]}]}',
      },
    ])
    expect(stripAskUsrMarkers(broken, '[ASK]')).toBe('before [ASK] after')
  })

  test('extracts when option labels contain ]] sequences', () => {
    const text = '[[askusr: {"questions":[{"question":"x","options":["a]]b","c d"]}]}]]'
    const markers = extractAskUsrMarkers(text)
    expect(markers).toHaveLength(1)
    expect(markers[0]?.payload).toBe('{"questions":[{"question":"x","options":["a]]b","c d"]}]}')
    expect(stripAskUsrMarkers(text, '')).toBe('')
  })

  test('does not match until at least one closing bracket arrives', () => {
    expect(extractAskUsrMarkers('[[askusr: {"question":"A?","options":["A","B"]}}')).toEqual([])
  })

  test('accepts the real-world missing-bracket multi-question payload', () => {
    const text = [
      '可以执行，但当前不能诚实地称为“545 项全部重导”：',
      '',
      '- 5 个仍被技能引用的 NP 资源标记了 IgnoreScan=1。',
      '',
      '[[askusr: {"questions":[{"question":"5 个标记 IgnoreScan=1、但仍被技能配置引用的 NP 资源如何处理？","options":["保留现有产物，不强制重导（推荐；尊重忽略标记，并纳入全量回读）","明确强制重导这 5 项（风险较高，会覆盖显式忽略标记）"]},{"question":"Box2D 的 2 个缺失产物和 5 个无源历史产物如何处理？","options":["生成缺失的 2 个并保留无源的 5 个（推荐；非破坏，最终 547 项）","生成缺失的 2 个并删除无源的 5 个（严格按源收敛，最终 542 项）","维持现有 545 项，不生成也不删除（不能称为源全集已导出）"]}]}]',
    ].join('\n')

    const markers = extractAskUsrMarkers(text)
    expect(markers).toHaveLength(1)
    const payload = JSON.parse(markers[0]!.payload) as {
      questions: Array<{ question: string; options: string[] }>
    }
    expect(payload.questions).toHaveLength(2)
    expect(payload.questions[0]?.options).toHaveLength(2)
    expect(payload.questions[1]?.options).toHaveLength(3)
    expect(stripAskUsrMarkers(text, '_ASK_')).toContain('_ASK_')
    expect(stripAskUsrMarkers(text, '_ASK_')).not.toContain('[[askusr:')
  })

  test('tolerates an extra root closing brace before marker brackets', () => {
    // 模型常输出 `[[askusr: {...}}]`（root 后再多一个 }），旧扫描会在合法
    // object 结束后看到 `}` 而不是 `]`，整段匹配失败 → 飞书不弹选项卡。
    const good = 'before [[askusr: {"questions":[{"question":"Pick?","options":["A","B"]}]}]] after'
    const extraBraceOne = 'before [[askusr: {"questions":[{"question":"Pick?","options":["A","B"]}]}}] after'
    const extraBraceTwo = 'before [[askusr: {"questions":[{"question":"Pick?","options":["A","B"]}]}}]] after'

    for (const text of [good, extraBraceOne, extraBraceTwo]) {
      const markers = extractAskUsrMarkers(text)
      expect(markers).toHaveLength(1)
      expect(markers[0]?.payload).toBe('{"questions":[{"question":"Pick?","options":["A","B"]}]}')
      expect(JSON.parse(markers[0]!.payload)).toEqual({
        questions: [{ question: 'Pick?', options: ['A', 'B'] }],
      })
      expect(stripAskUsrMarkers(text, '[ASK]')).toBe('before [ASK] after')
    }
  })

  test('accepts the real-world extra-brace single-question payload', () => {
    // 用户在飞书里贴出的真实坏 marker：root 多一个 }，且只关一层 ]
    const text = '[[askusr: {"questions":[{"question":"当前 main 已与 origin/main 一致；upstream/main 有 8 个独有提交（0.12.5 升至 0.12.9），合并预检有 13 处冲突，且当前工作树有 3 处本地改动。请选择下一步：","options":["仅保留当前 origin/main，并输出完整上游变更报告","在独立 worktree 合并 upstream/main 并验证，当前工作树不动","直接在当前工程合并并处理冲突，先妥善保留本地改动"]}]}}]'

    const markers = extractAskUsrMarkers(text)
    expect(markers).toHaveLength(1)
    const payload = JSON.parse(markers[0]!.payload) as {
      questions: Array<{ question: string; options: string[] }>
    }
    expect(payload.questions).toHaveLength(1)
    expect(payload.questions[0]?.options).toHaveLength(3)
    expect(stripAskUsrMarkers(text, '_ASK_')).toBe('_ASK_')
  })

  test('does not swallow a following send marker when extra braces appear', () => {
    const text = '[[askusr: {"questions":[{"question":"Pick?","options":["A","B"]}]}}]] [[send: /tmp/x.png]]'
    const markers = extractAskUsrMarkers(text)
    expect(markers).toHaveLength(1)
    expect(markers[0]?.payload).toBe('{"questions":[{"question":"Pick?","options":["A","B"]}]}')
    expect(extractSendMarkerPaths(text)).toEqual(['/tmp/x.png'])
    expect(stripAskUsrMarkers(text, '')).toBe(' [[send: /tmp/x.png]]')
  })
})

describe('normalizeOutboundPath', () => {
  test('win32: rewrites MSYS drive prefix to native path', () => {
    expect(normalizeOutboundPath('/c/Users/maoxiandao2/winctl_screen.jpg', 'win32'))
      .toBe('C:\\Users\\maoxiandao2\\winctl_screen.jpg')
    expect(normalizeOutboundPath('/d/projects/a/b.png', 'win32'))
      .toBe('D:\\projects\\a\\b.png')
  })

  test('win32: leaves native Windows paths untouched', () => {
    expect(normalizeOutboundPath('C:\\Users\\a\\x.jpg', 'win32')).toBe('C:\\Users\\a\\x.jpg')
    expect(normalizeOutboundPath('C:/Users/a/x.jpg', 'win32')).toBe('C:/Users/a/x.jpg')
  })

  test('win32: leaves non-drive POSIX absolutes untouched', () => {
    expect(normalizeOutboundPath('/home/a/x.jpg', 'win32')).toBe('/home/a/x.jpg')
    expect(normalizeOutboundPath('/tmp/a', 'win32')).toBe('/tmp/a')
    expect(normalizeOutboundPath('/usr/bin/x', 'win32')).toBe('/usr/bin/x')
  })

  test('non-win32: no-op even for MSYS-looking paths', () => {
    expect(normalizeOutboundPath('/c/Users/a/x.jpg', 'linux')).toBe('/c/Users/a/x.jpg')
    expect(normalizeOutboundPath('/c/Users/a/x.jpg', 'darwin')).toBe('/c/Users/a/x.jpg')
  })
})

describe('isLodestarConfigFile', () => {
  test('matches the config file itself and every other way to reach the same file', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'lodestar-config-match-')))
    try {
      const config = join(root, 'config.toml')
      writeFileSync(config, '[feishu]\napp_secret = "secret"\n')
      const other = join(root, 'notes.toml')
      writeFileSync(other, 'x = 1\n')
      symlinkSync(config, join(root, 'link.toml'))
      symlinkSync(root, join(root, 'dir-link'))
      linkSync(config, join(root, 'hard.toml'))
      expect(isLodestarConfigFile(config, config)).toBe(true)
      expect(isLodestarConfigFile(join(root, 'link.toml'), config)).toBe(true)
      expect(isLodestarConfigFile(join(root, 'dir-link', 'config.toml'), config)).toBe(true)
      expect(isLodestarConfigFile(join(root, 'hard.toml'), config)).toBe(true)
      // A case-insensitive file system (macOS, Windows) reaches the same file with another spelling.
      const upper = join(root, 'CONFIG.toml')
      expect(isLodestarConfigFile(upper, config)).toBe(existsSync(upper))
      // A symlink to the config, given as the config location, still compares by the file it points to.
      expect(isLodestarConfigFile(config, join(root, 'link.toml'))).toBe(true)

      expect(isLodestarConfigFile(other, config)).toBe(false)
      expect(isLodestarConfigFile(root, config)).toBe(false)
      expect(isLodestarConfigFile(join(root, 'missing.toml'), config)).toBe(false)
      expect(isLodestarConfigFile(other, join(root, 'no-config.toml'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('defaults to the config file the daemon reads (LODESTAR_CONFIG in tests)', () => {
    expect(CONFIG_FILE).toBe(process.env.LODESTAR_CONFIG!)
    expect(isLodestarConfigFile(CONFIG_FILE)).toBe(true)
  })
})
