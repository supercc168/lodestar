/**
 * temp-session leases + 群 API 两件测试(上游 ff44afb feishu-temp-lease.test.ts
 * 3 例近原样 + 本地叠加:重复租约守卫、createTempChatForSession 同名拒绝、
 * disbandChatForSessionExact 删除前复核)。
 *
 * Harness 同 feishu-turns-map.test.ts:子进程 fresh-state(bunfig [test].preload
 * 的 feishu mock 使进程内锚模式无法触达真实模块,开放问题 3 例外通道)。
 * 群 API 失败路径经 exported `client` 的 im.chat.* 方法子进程内 monkey-patch
 * 驱动(真 throw/真拒,零真实出网)。
 */
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

function runFresh(work: string, leases?: object) {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-temp-lease-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  if (leases) writeFileSync(join(dataDir, 'temp-session-leases.json'), JSON.stringify(leases))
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
    const {
      bindSessionToChat,
      bindSessionModel,
      bindSessionResume,
      clearSessionConversationState,
      getSessionModelSelection,
      getSessionResume,
      getTurnAnchors,
      hasTempSessionLease,
      listTempSessionLeases,
      loadTempSessionLeases,
      mainChatIdForSession,
      mainSessionName,
      registerTempSessionLease,
      renameSessionConversationState,
      seedTurnAnchors,
      tempChatName,
      tempProjectName,
      tempRoleChatName,
      tempSessionLeaseNameForChat,
      withChatNameLock,
    } = feishu
    import { readFileSync } from 'node:fs'
    import { join } from 'node:path'
    const dataDir = ${JSON.stringify(dataDir)}
    const out = value => process.stdout.write('@@@' + JSON.stringify(value) + '@@@')
    ${work}
  `
  try {
    const result = Bun.spawnSync({
      cmd: [process.execPath, '--eval', script],
      env: { ...process.env, LODESTAR_DATA_DIR: dataDir, LODESTAR_CONFIG: configFile },
    })
    const stdout = result.stdout.toString()
    const marker = stdout.match(/@@@([\s\S]*?)@@@/)
    if (!marker) throw new Error(`missing result marker\nstdout=${stdout}\nstderr=${result.stderr.toString()}`)
    return { exitCode: result.exitCode, value: JSON.parse(marker[1]), stderr: result.stderr.toString() }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('temporary-session leases', () => {
  test('maps main, WT, BTW and BTW-from-WT sessions back to the main group', () => {
    const result = runFresh(`
      bindSessionToChat('project', 'oc_main')
      out({
        names: [
          mainSessionName('project'),
          mainSessionName('project*0821-1337'),
          mainSessionName('project[feature]'),
          mainSessionName('project[feature]*0821-1337'),
        ],
        chats: [
          mainChatIdForSession('project', 'oc_current'),
          mainChatIdForSession('project*0821-1337', 'oc_temp'),
          mainChatIdForSession('project[feature]', 'oc_worktree'),
          mainChatIdForSession('project[feature]*0821-1337', 'oc_temp_worktree'),
        ],
      })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value).toEqual({
      names: ['project', 'project', 'project', 'project'],
      chats: ['oc_main', 'oc_main', 'oc_main', 'oc_main'],
    })
  })

  test('lists leases newest first and cannot expose mutable state', () => {
    const result = runFresh(`
      const realNow = Date.now
      Date.now = () => 1000
      registerTempSessionLease('project*old', 'oc_old')
      Date.now = () => 2000
      registerTempSessionLease('project*new', 'oc_new')
      Date.now = realNow
      const listed = listTempSessionLeases()
      listed[0].sessionName = 'tampered'
      out({ listed, again: listTempSessionLeases() })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.listed).toEqual([
      { sessionName: 'tampered', chatId: 'oc_new', createdAt: 2000 },
      { sessionName: 'project*old', chatId: 'oc_old', createdAt: 1000 },
    ])
    expect(result.value.again).toEqual([
      { sessionName: 'project*new', chatId: 'oc_new', createdAt: 2000 },
      { sessionName: 'project*old', chatId: 'oc_old', createdAt: 1000 },
    ])
  })

  test('resolves role-named BTW sessions back to their main project and group', () => {
    const result = runFresh(`
      bindSessionToChat('project', 'oc_main')
      registerTempSessionLease('project*修复登录', 'oc_temp')
      loadTempSessionLeases()
      out({
        projects: [
          tempProjectName('project*修复登录'),
          tempProjectName('project*修复登录-2'),
          tempProjectName('project[feature]*修复登录'),
        ],
        names: [
          mainSessionName('project*修复登录'),
          mainSessionName('project*修复登录-2'),
          mainSessionName('project[feature]*修复登录'),
        ],
        chats: [
          mainChatIdForSession('project*修复登录', 'oc_temp'),
          mainChatIdForSession('project[feature]*修复登录', 'oc_temp_worktree'),
        ],
        leased: hasTempSessionLease('project*修复登录', 'oc_temp'),
      })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value).toEqual({
      projects: ['project', 'project', 'project[feature]'],
      names: ['project', 'project', 'project'],
      chats: ['oc_main', 'oc_main'],
      leased: true,
    })
  })

  test('builds role-based names and keeps time-stamped defaults', () => {
    const result = runFresh(`
      const first = tempChatName('project', [], '修复 登录')
      const second = tempChatName('project', [first], '修复 登录')
      out({ first, second, legacy: tempChatName('project') })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.first).toBe('project*修复_登录')
    expect(result.value.second).toBe('project*修复_登录-2')
    expect(result.value.legacy).toMatch(/^project\*\d{4}-\d{4}$/)
  })

  test('备注群名精确对应同一个群，不因已有同名群而加后缀', () => {
    const result = runFresh(`
      out({
        first: tempRoleChatName('project', '修复 登录'),
        again: tempRoleChatName('project', '修复 登录'),
        otherProject: tempRoleChatName('project[feature]', '修复 登录'),
        empty: (() => { try { tempRoleChatName('project', '🚀') } catch (e) { return e instanceof Error ? e.message : String(e) } })(),
      })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.first).toBe('project*修复_登录')
    expect(result.value.again).toBe('project*修复_登录')
    expect(result.value.otherProject).toBe('project[feature]*修复_登录')
    expect(result.value.empty).toContain('temporary role')
  })

  test('同名 ensure 串行执行，不同名互不等待', async () => {
    const result = runFresh(`
      const order = []
      const tick = () => new Promise(resolve => setTimeout(resolve, 0))
      let release
      const gate = new Promise(resolve => { release = resolve })
      const first = withChatNameLock('project*修复', async () => {
        order.push('same:in')
        await gate
        order.push('same:out')
      })
      const second = withChatNameLock('project*修复', async () => { order.push('same:second') })
      const other = withChatNameLock('project*其他', async () => { order.push('other') })
      await tick()
      release()
      await Promise.all([first, second, other])
      out(order)
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value).toEqual(['same:in', 'other', 'same:out', 'same:second'])
  })

  test('persists and reloads exact chat/name ownership', () => {
    const result = runFresh(`
      feishu.registerTempSessionLease('project*0821-1337', 'oc_temp')
      feishu.loadTempSessionLeases()
      out({
        leased: feishu.hasTempSessionLease('project*0821-1337', 'oc_temp'),
        wrongChat: feishu.hasTempSessionLease('project*0821-1337', 'oc_other'),
        persisted: JSON.parse(readFileSync(join(dataDir, 'temp-session-leases.json'), 'utf8')),
      })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.leased).toBe(true)
    expect(result.value.wrongChat).toBe(false)
    expect(result.value.persisted.oc_temp).toMatchObject({
      sessionName: 'project*0821-1337', chatId: 'oc_temp',
    })
  })

  test('permanent session cleanup removes the exact persisted lease', () => {
    const result = runFresh(`
      feishu.loadTempSessionLeases()
      feishu.clearSessionConversationState('project*0821-1337')
      out({
        leased: feishu.hasTempSessionLease('project*0821-1337', 'oc_temp'),
        persisted: JSON.parse(readFileSync(join(dataDir, 'temp-session-leases.json'), 'utf8')),
      })
    `, {
      oc_temp: { sessionName: 'project*0821-1337', chatId: 'oc_temp', createdAt: 1 },
    })
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value).toEqual({ leased: false, persisted: {} })
  })

  test('rejects ordinary groups that merely look temporary', () => {
    const result = runFresh(`
      let error = ''
      try { feishu.registerTempSessionLease('ordinary-project', 'oc_normal') }
      catch (value) { error = value instanceof Error ? value.message : String(value) }
      out({ error, leased: feishu.hasTempSessionLease('ordinary-project', 'oc_normal') })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.error).toContain('non-temporary')
    expect(result.value.leased).toBe(false)
  })

  test('rejects re-leasing a name that is already leased to another chat', () => {
    const result = runFresh(`
      feishu.registerTempSessionLease('project*0821-1337', 'oc_first')
      let error = ''
      try { feishu.registerTempSessionLease('project*0821-1337', 'oc_second') }
      catch (value) { error = value instanceof Error ? value.message : String(value) }
      out({
        error,
        first: feishu.hasTempSessionLease('project*0821-1337', 'oc_first'),
        second: feishu.hasTempSessionLease('project*0821-1337', 'oc_second'),
      })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.error).toContain('already leased')
    expect(result.value.first).toBe(true)
    expect(result.value.second).toBe(false)
  })
})

describe('temporary-session chat API guards', () => {
  test('createTempChatForSession throws for an existing same-name chat and never creates/joins', () => {
    const result = runFresh(`
      const name = 'project*0821-1337'
      feishu.preferredChatForSession.set(name, 'oc_exist')
      feishu.chatNameCache.set('oc_exist', name)
      const calls = { create: 0 }
      feishu.client.im.chat.get = async () => ({ code: 0, data: { name, chat_status: 'normal' } })
      feishu.client.im.chat.create = async () => { calls.create++; return { code: 0, data: { chat_id: 'oc_new' } } }
      let error = ''
      try { await feishu.createTempChatForSession(name, 'ou_user') }
      catch (value) { error = value instanceof Error ? value.message : String(value) }
      out({ error, createCalls: calls.create })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.error).toContain('temporary group name already exists')
    expect(result.value.createCalls).toBe(0)
  })

  test('createTempChatForSession creates a brand-new chat when no same-name chat exists', () => {
    const result = runFresh(`
      const name = 'project*0821-1337'
      feishu.client.im.chat.list = async () => ({ code: 0, data: { items: [] } })
      feishu.client.im.chat.create = async () => ({ code: 0, data: { chat_id: 'oc_new' } })
      const created = await feishu.createTempChatForSession(name, 'ou_user')
      out({ created, bound: feishu.preferredChatForSession.get(name) ?? null })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.created).toEqual({ chatId: 'oc_new', created: true, joined: true })
    expect(result.value.bound).toBe('oc_new')
  })

  test('disbandChatForSessionExact re-verifies name and status before deleting', () => {
    const result = runFresh(`
      const name = 'project*0821-1337'
      const calls = { delete: 0 }
      feishu.client.im.chat.delete = async () => { calls.delete++; return { code: 0 } }

      // 名字不匹配 → 拒删
      feishu.client.im.chat.get = async () => ({ code: 0, data: { name: 'other-group', chat_status: 'normal' } })
      let nameError = ''
      try { await feishu.disbandChatForSessionExact(name, 'oc_temp') }
      catch (value) { nameError = value instanceof Error ? value.message : String(value) }

      // 状态异常 → 拒删
      feishu.client.im.chat.get = async () => ({ code: 0, data: { name, chat_status: 'dissolved' } })
      let statusError = ''
      try { await feishu.disbandChatForSessionExact(name, 'oc_temp') }
      catch (value) { statusError = value instanceof Error ? value.message : String(value) }

      const deletesBeforeMatch = calls.delete

      // 复核通过 → 才删
      feishu.client.im.chat.get = async () => ({ code: 0, data: { name, chat_status: 'normal' } })
      const done = await feishu.disbandChatForSessionExact(name, 'oc_temp')
      out({ nameError, statusError, deletesBeforeMatch, done, deleteCalls: calls.delete })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.nameError).toContain('refusing to delete')
    expect(result.value.nameError).toContain('other-group')
    expect(result.value.statusError).toContain('refusing to delete')
    expect(result.value.statusError).toContain('dissolved')
    expect(result.value.deletesBeforeMatch).toBe(0)
    expect(result.value.done).toEqual({ chatId: 'oc_temp', disbanded: true })
    expect(result.value.deleteCalls).toBe(1)
  })

  test('renameSessionConversationState migrates lease, binding, resume, model and turns without clobbering another chat', () => {
    const result = runFresh(`
      const realNow = Date.now
      Date.now = () => 12345
      registerTempSessionLease('project*1227-1410', 'oc_temp')
      Date.now = realNow
      bindSessionToChat('project*1227-1410', 'oc_temp')
      bindSessionResume('project*1227-1410', { provider: 'claude', sessionId: 'sid-1', cwd: '/work/project' })
      bindSessionModel('project*1227-1410', 'claude', 'claude-opus-4', 'high', 'claude-sub')
      seedTurnAnchors('project*1227-1410', [{
        checkpoint: { provider: 'claude', source: { provider: 'claude', sessionId: 'sid-1', cwd: '/work/project' }, throughMessageId: 'm1' },
        preview: 'hello', ts: 1000, writes: [],
      }])

      const owns = renameSessionConversationState('project*1227-1410', 'project*blood语言研究', 'oc_temp')
      const migrated = {
        owns,
        oldLease: hasTempSessionLease('project*1227-1410', 'oc_temp'),
        newLease: hasTempSessionLease('project*blood语言研究', 'oc_temp'),
        leaseName: tempSessionLeaseNameForChat('oc_temp'),
        leases: listTempSessionLeases(),
        oldChat: feishu.boundChatIdForSession('project*1227-1410'),
        newChat: feishu.boundChatIdForSession('project*blood语言研究'),
        oldResume: getSessionResume('project*1227-1410', 'claude'),
        newResume: getSessionResume('project*blood语言研究', 'claude'),
        oldModel: getSessionModelSelection('project*1227-1410'),
        newModel: getSessionModelSelection('project*blood语言研究'),
        oldTurns: getTurnAnchors('project*1227-1410').length,
        newTurns: getTurnAnchors('project*blood语言研究').length,
      }

      // If the old name was already rebound to another chat, only this chat's lease moves.
      registerTempSessionLease('other*1227-1410', 'oc_a')
      bindSessionToChat('other*1227-1410', 'oc_b')
      bindSessionResume('other*1227-1410', { provider: 'claude', sessionId: 'sid-other', cwd: '/work/other' })
      bindSessionModel('other*1227-1410', 'claude', 'claude-sonnet-4', 'medium', 'claude-sub')
      const ownsForeign = renameSessionConversationState('other*1227-1410', 'other*renamed', 'oc_a')
      out({
        migrated,
        ownsForeign,
        foreignLeaseMoved: hasTempSessionLease('other*renamed', 'oc_a'),
        foreignChat: feishu.boundChatIdForSession('other*1227-1410'),
        foreignResume: getSessionResume('other*1227-1410', 'claude'),
        foreignModel: getSessionModelSelection('other*1227-1410'),
        movedForeignResume: getSessionResume('other*renamed', 'claude'),
      })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.migrated).toEqual({
      owns: true,
      oldLease: false,
      newLease: true,
      leaseName: 'project*blood语言研究',
      leases: [{ sessionName: 'project*blood语言研究', chatId: 'oc_temp', createdAt: 12345 }],
      oldChat: null,
      newChat: 'oc_temp',
      oldResume: null,
      newResume: 'sid-1',
      oldModel: null,
      newModel: { provider: 'claude', model: 'claude-opus-4', effort: 'high', tokenSourceId: 'claude-sub' },
      oldTurns: 0,
      newTurns: 1,
    })
    expect(result.value.ownsForeign).toBe(false)
    expect(result.value.foreignLeaseMoved).toBe(true)
    expect(result.value.foreignChat).toBe('oc_b')
    expect(result.value.foreignResume).toBe('sid-other')
    expect(result.value.foreignModel).toEqual({ provider: 'claude', model: 'claude-sonnet-4', effort: 'medium', tokenSourceId: 'claude-sub' })
    expect(result.value.movedForeignResume).toBeNull()
  })

  test('disbandChatForSessionExact allows sanitized exact matches and rejects different same-base or cross-base names', () => {
    const result = runFresh(`
      const calls = { delete: 0 }
      feishu.client.im.chat.delete = async () => { calls.delete++; return { code: 0 } }

      feishu.client.im.chat.get = async () => ({ code: 0, data: { name: 'project*blood 语言研究', chat_status: 'normal' } })
      const allowed = await feishu.disbandChatForSessionExact('project*blood_语言研究', 'oc_temp')

      feishu.client.im.chat.get = async () => ({ code: 0, data: { name: 'project*别的群', chat_status: 'normal' } })
      let sameBaseErr = ''
      try { await feishu.disbandChatForSessionExact('project*blood_语言研究', 'oc_temp') }
      catch (value) { sameBaseErr = value instanceof Error ? value.message : String(value) }

      feishu.client.im.chat.get = async () => ({ code: 0, data: { name: 'project', chat_status: 'normal' } })
      let mainErr = ''
      try { await feishu.disbandChatForSessionExact('project*1227-1410', 'oc_temp') }
      catch (value) { mainErr = value instanceof Error ? value.message : String(value) }

      feishu.client.im.chat.get = async () => ({ code: 0, data: { name: 'other*topic', chat_status: 'normal' } })
      let otherErr = ''
      try { await feishu.disbandChatForSessionExact('project*1227-1410', 'oc_temp') }
      catch (value) { otherErr = value instanceof Error ? value.message : String(value) }

      out({ allowed, sameBaseErr, mainErr, otherErr, deleteCalls: calls.delete })
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.value.allowed).toEqual({ chatId: 'oc_temp', disbanded: true })
    expect(result.value.sameBaseErr).toContain('refusing to delete')
    expect(result.value.mainErr).toContain('refusing to delete')
    expect(result.value.otherErr).toContain('refusing to delete')
    expect(result.value.deleteCalls).toBe(1)
  })
})
