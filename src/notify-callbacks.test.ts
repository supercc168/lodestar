import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  __setPendingReplyForTest,
  __setStoreFileForTest,
  buildNotifyResult,
  beginCallbackDispatch,
  clearDispatching,
  dispatchCallback,
  findPendingReply,
  get,
  hasReplyMessage,
  isDispatching,
  loadCallbacks,
  markResolved,
  markUnknown,
  notifyActionRefusal,
  pendingRepliesForChat,
  prune,
  recordCallbackSuccess,
  recordCallbackFailure,
  register,
  setDispatching,
  setReplyState,
  validateNotifyInteraction,
  type NotifyRegistration,
} from './notify-callbacks'

import * as network from './network'

// These tests exercise callback payloads and outcomes; proxy selection is covered by network.test.ts.
let restoreCallbackTransport: () => void = () => {}
beforeEach(() => {
  const transport = spyOn(network, 'localFetch').mockImplementation((url, init) => globalThis.fetch(url, init))
  restoreCallbackTransport = () => transport.mockRestore()
})
afterEach(() => { restoreCallbackTransport() })

let tempDir: string
let tempFile: string

function sampleReg(overrides: Partial<NotifyRegistration> = {}): NotifyRegistration {
  return {
    notifyId: 'nf_test1',
    callbackUrl: 'http://127.0.0.1:9999/hook',
    chatId: 'oc_chat',
    messageId: 'om_msg',
    project: 'feishu',
    title: 'ops',
    text: 'approve?',
    level: 'info',
    imageKeys: [],
    buttons: [{ id: 'approve', text: '✅ 通过', type: 'primary' }],
    createdAt: Date.now(),
    ...overrides,
  }
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'lodestar-nc-'))
  tempFile = join(tempDir, 'notify-callbacks.json')
  __setStoreFileForTest(tempFile)  // also clears the in-memory map
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('notify-callbacks store', () => {
  test('forwarded notification controls are refused before dispatch, including the separate cancel card', () => {
    const action = (kind: string, chat?: string, message?: string) => notifyActionRefusal({
      action: { value: { notify_id: 'nf_test1', kind } }, context: { open_chat_id: chat, open_message_id: message },
    })
    expect(action('notify_callback')).toContain('过期')
    register(sampleReg({ replyState: { status: 'waiting', id: 'r', openedAt: Date.now(), promptMessageId: 'om_reply' } }))
    for (const kind of ['notify_callback', 'notify_reply', 'notify_reply_cancel']) {
      const messageId = kind === 'notify_reply_cancel' ? 'om_reply' : 'om_msg'
      expect(action(kind)).toBeNull()
      expect(action(kind, 'oc_chat', messageId)).toBeNull()
      expect(action(kind, 'oc_other', messageId)).toContain('原通知')
      expect(action(kind, 'oc_chat', 'om_forwarded')).toContain('原通知')
    }
    expect(action('notify_reply_cancel', 'oc_chat', 'om_msg')).toContain('原通知')
    expect(action('model_page', 'oc_other', 'om_other')).toBeNull()
  })

  test('register + get round-trip', () => {
    expect(get('nf_test1')).toBeUndefined()
    register(sampleReg())
    const got = get('nf_test1')
    expect(got?.callbackUrl).toBe('http://127.0.0.1:9999/hook')
    expect(got?.buttons[0].id).toBe('approve')
    expect(got?.resolvedAt).toBeUndefined()
  })

  test('persistence survives a fresh load (reload from disk)', () => {
    register(sampleReg({ notifyId: 'nf_persist' }))
    // Simulate a daemon restart: in-memory map is wiped, then we reload
    // from the same file path.
    __setStoreFileForTest(tempFile)  // clear memory but keep the file
    loadCallbacks()
    expect(get('nf_persist')?.messageId).toBe('om_msg')
  })

  test('markResolved stamps resolvedAt + resolvedBy and persists', () => {
    register(sampleReg())
    markResolved('nf_test1', 'approve', 'ou_user1')
    const got = get('nf_test1')
    expect(got?.resolvedAt).toBeGreaterThan(0)
    expect(got?.resolvedBy).toEqual({ buttonId: 'approve' })
    // The state file never contains the raw open_id; a fresh load has only
    // the stable hash and can still match the person.
    const disk = readFileSync(tempFile, 'utf8')
    expect(disk).not.toContain('ou_user1')
    expect(disk).not.toContain('openId')
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_test1')?.resolvedBy).toEqual({ buttonId: 'approve' })
  })

  test('legacy raw openId is removed on load; the prompt cannot resume without an identity', () => {
    register(sampleReg())
    // Simulate an older store that still wrote the raw value.
    const legacy = JSON.parse(readFileSync(tempFile, 'utf8'))
    legacy.nf_test1.replyState = {
      id: 'reply-1', openId: 'ou_legacy', promptMessageId: 'om_prompt', openedAt: Date.now(), status: 'waiting',
    }
    writeFileSync(tempFile, JSON.stringify(legacy))
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_test1')?.replyState?.openId).toBeUndefined()
    expect(get('nf_test1')?.replyState?.status).toBe('cancelled')
    expect(get('nf_test1')?.replyState?.cancelReason).toBe('restart')
    expect(findPendingReply('oc_chat', 'ou_legacy')).toBeUndefined()
    expect(readFileSync(tempFile, 'utf8')).not.toContain('ou_legacy')
    expect(readFileSync(tempFile, 'utf8')).not.toContain('openId')
  })

  test('markResolved exposes persistence failure and rolls back the resolved flag', () => {
    register(sampleReg())
    // A regular file cannot be used as a parent directory, forcing the atomic
    // writer to fail without relying on platform-specific chmod semantics.
    __setStoreFileForTest(join(tempFile, 'child.json'), false)

    expect(() => markResolved('nf_test1', 'approve', 'ou_user1')).toThrow()
    expect(get('nf_test1')?.resolvedAt).toBeUndefined()
    expect(get('nf_test1')?.resolvedBy).toBeUndefined()
  })

  test('successful external callback becomes non-retryable unknown when tombstone persistence fails', () => {
    register(sampleReg())
    __setStoreFileForTest(join(tempFile, 'child.json'), false)

    const outcome = recordCallbackSuccess('nf_test1', 'approve', 'ou_user1')

    expect(outcome.state).toBe('unknown')
    expect(get('nf_test1')?.resolvedAt).toBeUndefined()
    expect(get('nf_test1')?.unknownAt).toBeGreaterThan(0)
    expect(get('nf_test1')?.unknownBy).toEqual({ buttonId: 'approve' })
    expect(get('nf_test1')?.unknownReason).toContain('tombstone persistence')
  })

  test('prune(now) drops entries older than 7 days, keeps fresh', () => {
    const now = 1_700_000_000_000
    register(sampleReg({ notifyId: 'nf_old', createdAt: now - 8 * 24 * 3600_000 }))
    register(sampleReg({ notifyId: 'nf_new', createdAt: now - 1 * 3600_000 }))
    const removed = prune(now)
    expect(removed).toBe(1)
    expect(get('nf_old')).toBeUndefined()
    expect(get('nf_new')).toBeDefined()
  })

  test('pruning cannot discard a pending callback between dispatch and confirmation', () => {
    const now = Date.now()
    register(sampleReg({ createdAt: now - 8 * 24 * 3600_000 }))
    beginCallbackDispatch('nf_test1', 'approve', 'ou_user')
    setDispatching('nf_test1')
    expect(prune(now)).toBe(0)
    expect(recordCallbackSuccess('nf_test1', 'approve', 'ou_user')).toEqual({ state: 'complete' })
    clearDispatching('nf_test1')
    expect(prune(now)).toBe(1)
  })

  test('only a missing store is treated as first boot; unreadable and malformed stores fail visibly', () => {
    expect(loadCallbacks()).toEqual([])
    for (const contents of ['{ not valid json', 'null', '[]']) {
      writeFileSync(tempFile, contents)
      __setStoreFileForTest(tempFile)
      expect(() => loadCallbacks()).toThrow()
      expect(readFileSync(tempFile, 'utf8')).toBe(contents)
    }
    __setStoreFileForTest(tempDir)
    expect(() => loadCallbacks()).toThrow()
  })

  test('a button callback interrupted after durable dispatch becomes UNKNOWN on restart', () => {
    register(sampleReg())
    beginCallbackDispatch('nf_test1', 'approve', 'ou_operator')
    expect(() => beginCallbackDispatch('nf_test1', 'approve', 'ou_operator')).toThrow()
    __setStoreFileForTest(tempFile)
    const recovered = loadCallbacks()
    expect(recovered.map(reg => reg.notifyId)).toEqual(['nf_test1'])
    expect(buildNotifyResult(get('nf_test1')!)).toMatchObject({
      resolved: false, unknown: true, button: { id: 'approve' },
    })
    expect(() => beginCallbackDispatch('nf_test1', 'approve', 'ou_operator')).toThrow()
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_test1')?.unknownAt).toBeDefined()
  })

  test('dispatch cannot begin when its pending marker cannot be saved', () => {
    register(sampleReg())
    __setStoreFileForTest(join(tempFile, 'child.json'), false)
    expect(() => beginCallbackDispatch('nf_test1', 'approve', 'ou_operator')).toThrow()
    expect(get('nf_test1')?.dispatchState).toBeUndefined()
  })

  test('confirmed success and failed dispatch clear the pending marker durably', () => {
    register(sampleReg())
    beginCallbackDispatch('nf_test1', 'approve', 'ou_operator')
    expect(recordCallbackFailure('nf_test1')).toEqual({ state: 'retry' })
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_test1')?.dispatchState).toBeUndefined()
    expect(get('nf_test1')?.unknownAt).toBeUndefined()
    beginCallbackDispatch('nf_test1', 'approve', 'ou_operator')
    expect(recordCallbackSuccess('nf_test1', 'approve', 'ou_operator')).toEqual({ state: 'complete' })
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_test1')?.dispatchState).toBeUndefined()
    expect(get('nf_test1')?.resolvedAt).toBeDefined()
  })

  test.each(['success', 'failure'])('failed %s persistence keeps the original dispatch nonretryable after restart', outcome => {
    register(sampleReg())
    beginCallbackDispatch('nf_test1', 'approve', 'ou_operator')
    __setStoreFileForTest(join(tempFile, 'child.json'), false)
    const recorded = outcome === 'success'
      ? recordCallbackSuccess('nf_test1', 'approve', 'ou_operator') : recordCallbackFailure('nf_test1')
    expect(recorded.state).toBe('unknown')
    expect(get('nf_test1')?.unknownAt).toBeDefined()
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_test1')?.unknownAt).toBeDefined()
    expect(get('nf_test1')?.unknownBy?.buttonId).toBe('approve')
  })

  test('callbackUrl may be empty (pull / display-only mode still registers)', () => {
    register(sampleReg({ notifyId: 'nf_pull', callbackUrl: '' }))
    expect(get('nf_pull')?.callbackUrl).toBe('')
  })

  test('dispatching guard is in-memory only and survives a reload as cleared', () => {
    register(sampleReg({ notifyId: 'nf_dispatch' }))
    expect(isDispatching('nf_dispatch')).toBe(false)
    setDispatching('nf_dispatch')
    expect(isDispatching('nf_dispatch')).toBe(true)
    // A "restart" wipes the in-memory guard but persists registrations.
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(isDispatching('nf_dispatch')).toBe(false)
    expect(get('nf_dispatch')).toBeDefined()
    // Manual clear also works.
    setDispatching('nf_dispatch')
    clearDispatching('nf_dispatch')
    expect(isDispatching('nf_dispatch')).toBe(false)
  })
})

describe('durable resolved 墓碑 / markUnknown / 运行中修剪(上游 ec149d7)', () => {
  /** 让持久化必然失败:store 指向一个"父路径是普通文件"的位置,
   *  mkdirSync(parent) 必抛 ENOTDIR。clearMemory=false 保留内存态。 */
  function breakStoreKeepMemory(): void {
    const blocker = join(tempDir, 'blocker')
    writeFileSync(blocker, 'not a dir')
    __setStoreFileForTest(join(blocker, 'store.json'), false)
  }

  test('markResolved 找不到注册时抛出(不再静默吞)', () => {
    expect(() => markResolved('nf_missing', 'approve', 'ou_u')).toThrow(/not found/)
  })

  test('markResolved 持久化失败时回滚内存态并抛出(墓碑必须 durable)', () => {
    register(sampleReg({ notifyId: 'nf_rollback' }))
    breakStoreKeepMemory()
    expect(() => markResolved('nf_rollback', 'approve', 'ou_u')).toThrow()
    const got = get('nf_rollback')!
    expect(got.resolvedAt).toBeUndefined()
    expect(got.resolvedBy).toBeUndefined()
  })

  test('recordCallbackSuccess 正常路径 → complete,resolved 墓碑落盘重启可见', () => {
    register(sampleReg({ notifyId: 'nf_ok' }))
    expect(recordCallbackSuccess('nf_ok', 'approve', 'ou_u')).toEqual({ state: 'complete' })
    // 模拟重启:清内存 → 从盘重载,墓碑仍在 → 重复回调可拒
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_ok')?.resolvedAt).toBeGreaterThan(0)
    // 人员标识不落盘:重启后只留按钮墓碑
    expect(get('nf_ok')?.resolvedBy).toEqual({ buttonId: 'approve' })
  })

  test('外部成功但本地持久化失败 → markUnknown 冻结(不当可重试)', () => {
    register(sampleReg({ notifyId: 'nf_unknown' }))
    breakStoreKeepMemory()
    const recorded = recordCallbackSuccess('nf_unknown', 'approve', 'ou_u')
    expect(recorded.state).toBe('unknown')
    if (recorded.state !== 'unknown') throw new Error('expected unknown record')
    expect(recorded.detail).toContain('persistence failed')
    // 内存 guard 保留:unknownAt 冻结、resolvedAt 不得存在(冻结≠已解决)
    const got = get('nf_unknown')!
    expect(got.unknownAt).toBeGreaterThan(0)
    expect(got.unknownBy).toEqual({ buttonId: 'approve' })
    expect(got.resolvedAt).toBeUndefined()
    expect(typeof got.unknownReason).toBe('string')
  })

  test('markUnknown 可持久化时落盘,buildNotifyResult 暴露 unknown 分支', () => {
    register(sampleReg({ notifyId: 'nf_bnr_unknown' }))
    markUnknown('nf_bnr_unknown', 'approve', 'test freeze reason')
    const r = buildNotifyResult(get('nf_bnr_unknown')!) as any
    expect(r.resolved).toBe(false)
    expect(r.unknown).toBe(true)
    expect(r.button).toEqual({ id: 'approve', text: '✅ 通过', type: 'primary' })
    expect(r.unknown_by).toBeUndefined()
    expect(r.unknown_reason).toBe('test freeze reason')
    // 落盘后重启仍冻结
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_bnr_unknown')?.unknownAt).toBeGreaterThan(0)
  })

  test('运行中修剪:register 超过修剪间隔时驱逐 7 天+ 记录(不只 boot 时)', () => {
    register(sampleReg({ notifyId: 'nf_stale_run', createdAt: Date.now() - 8 * 24 * 3600_000 }))
    expect(get('nf_stale_run')).toBeDefined()
    // 快进 25h(> 24h 修剪间隔)再 register → 触发运行中 prune
    setSystemTime(new Date(Date.now() + 25 * 3600_000))
    try {
      register(sampleReg({ notifyId: 'nf_fresh_run', createdAt: Date.now() }))
      expect(get('nf_stale_run')).toBeUndefined()
      expect(get('nf_fresh_run')).toBeDefined()
    } finally {
      setSystemTime()
    }
  })
})

describe('buildNotifyResult (pull payload)', () => {
  test('pending ⇒ resolved:false, no button fields', () => {
    register(sampleReg({ notifyId: 'nf_pending' }))
    const r = buildNotifyResult(get('nf_pending')!) as any
    expect(r.resolved).toBe(false)
    expect(r.unknown).toBe(false)
    expect(r.notify_id).toBe('nf_pending')
    expect(r.project).toBe('feishu')
    expect(r.message_id).toBe('om_msg')
    expect(r.button).toBeUndefined()
    expect(r.resolved_at).toBeUndefined()
  })

  test('resolved ⇒ full verdict with button text/type but no operator identity', () => {
    register(sampleReg({ notifyId: 'nf_done' }))
    markResolved('nf_done', 'approve', 'ou_op')
    const r = buildNotifyResult(get('nf_done')!) as any
    expect(r.resolved).toBe(true)
    expect(r.button).toEqual({ id: 'approve', text: '✅ 通过', type: 'primary' })
    expect(typeof r.resolved_at).toBe('number')
    expect(r.resolved_by).toBeUndefined()
  })

  test('unknown ⇒ non-retryable ambiguous outcome with reason but no operator identity', () => {
    register(sampleReg({ notifyId: 'nf_unknown' }))
    __setStoreFileForTest(join(tempFile, 'child.json'), false)
    expect(recordCallbackSuccess('nf_unknown', 'approve', 'ou_op').state).toBe('unknown')

    const r = buildNotifyResult(get('nf_unknown')!) as any
    expect(r.resolved).toBe(false)
    expect(r.unknown).toBe(true)
    expect(r.button).toEqual({ id: 'approve', text: '✅ 通过', type: 'primary' })
    expect(r.unknown_by).toBeUndefined()
    expect(r.unknown_reason).toContain('tombstone persistence')
    // The local persistence error names the state file; the pull result is readable by any local process.
    expect(get('nf_unknown')!.unknownReason).toContain(tempFile)
    expect(r.unknown_reason).not.toContain(tempFile)
    expect(r.unknown_reason).toContain('<path>')
  })

  test('reply failure details are redacted like Agent diagnostics', () => {
    register(sampleReg({ notifyId: 'nf_reply_error', buttons: [], allowReply: true }))
    setReplyState('nf_reply_error', {
      id: 'reply-1', promptMessageId: 'om_prompt', openedAt: 1, status: 'failed',
      error: 'code=230002 message=chat oc_0123456789abcdef0123 user ou_0123456789abcdef0123456789abcdef a@corp.example /home/alice/alpha log_id=x',
    })
    const r = buildNotifyResult(get('nf_reply_error')!) as any
    expect(r.reply.status).toBe('failed')
    // The path placeholder must not swallow the log_id, same as the /notify 502 response.
    expect(r.reply.error).toBe('code=230002 message=chat <id> user … <email> <path> log_id=x')
  })

  test('pull results keep the Feishu log_id after a redacted path, like /notify error responses', () => {
    const detail = 'code=230099 message=Failed to create card content, ext=ErrMsg: schema invalid at /body/elements/1 log_id=20261128ABCDEF'
    register(sampleReg({ notifyId: 'nf_reply_logid', buttons: [], allowReply: true }))
    setReplyState('nf_reply_logid', { id: 'reply-2', promptMessageId: 'om_prompt', openedAt: 1, status: 'failed', error: `回复卡片更新失败：${detail}` })
    expect((buildNotifyResult(get('nf_reply_logid')!) as any).reply.error)
      .toBe('回复卡片更新失败：code=230099 message=Failed to create card content, ext=ErrMsg: schema invalid at <path> log_id=20261128ABCDEF')

    register(sampleReg({ notifyId: 'nf_unknown_logid' }))
    __setStoreFileForTest(join(tempFile, 'child.json'), false)
    expect(recordCallbackSuccess('nf_unknown_logid', 'approve', 'ou_op').state).toBe('unknown')
    get('nf_unknown_logid')!.unknownReason = `卡片更新失败：${detail}`
    expect((buildNotifyResult(get('nf_unknown_logid')!) as any).unknown_reason)
      .toBe('卡片更新失败：code=230099 message=Failed to create card content, ext=ErrMsg: schema invalid at <path> log_id=20261128ABCDEF')
  })
})

describe('versioned notify ownership', () => {
  function hash(value: unknown): string {
    const stable = (entry: unknown): string => {
      if (Array.isArray(entry)) return `[${entry.map(stable).join(',')}]`
      if (entry && typeof entry === 'object') {
        return `{${Object.entries(entry as Record<string, unknown>)
          .filter(([, child]) => child !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`)
          .join(',')}}`
      }
      return JSON.stringify(entry)
    }
    return createHash('sha256').update(stable(value)).digest('hex')
  }

  function versionedReg(overrides: Partial<NotifyRegistration> = {}): NotifyRegistration {
    return sampleReg({
      notifyId: 'nf_versioned',
      requestId: 'hub:instance:card',
      requestHash: 'request-hash',
      feishuUuid: 'stable-uuid',
      transportState: 'applied',
      desiredVersion: 3,
      appliedVersion: 3,
      desiredHash: 'desired-hash',
      appliedHash: 'desired-hash',
      desiredBody: {
        project: 'feishu', title: 'ops', text: 'approve?', level: 'info', images: [],
        buttons: [{ id: 'approve', text: '✅ 通过', type: 'primary' }],
        allowReply: false, callbackUrl: 'http://127.0.0.1:9999/hook',
      },
      ...overrides,
    })
  }

  test('only the applied version and original operator/chat/message binding may answer', () => {
    const reg = versionedReg()
    const valid = {
      version: 3, chatId: 'oc_chat', messageId: 'om_msg', project: 'feishu', openId: 'ou_operator',
    }
    expect(validateNotifyInteraction(reg, valid)).toBeNull()
    expect(validateNotifyInteraction(reg, { ...valid, version: 2 })).toContain('版本')
    expect(validateNotifyInteraction(reg, { ...valid, chatId: 'oc_forged' })).toContain('当前群')
    expect(validateNotifyInteraction(reg, { ...valid, messageId: 'om_forged' })).toContain('消息')
    expect(validateNotifyInteraction(reg, { ...valid, project: 'forged' })).toContain('项目')
    expect(validateNotifyInteraction(reg, { ...valid, openId: '' })).toContain('操作人')
    reg.transportState = 'pending'
    reg.desiredVersion = 4
    expect(validateNotifyInteraction(reg, valid)).toContain('版本')
  })

  test('legacy forwarded cards continue routing by stored notify_id while anonymous operators stay rejected', () => {
    const legacy = sampleReg()
    expect(validateNotifyInteraction(legacy, {
      chatId: 'oc_forwarded', messageId: 'om_forwarded', openId: 'ou_operator',
    })).toBeNull()
    expect(validateNotifyInteraction(legacy, {
      chatId: 'oc_forwarded', messageId: 'om_forwarded', openId: '',
    })).toContain('操作人')
  })

  test('request identities and unknown tombstones survive ordinary seven-day pruning', () => {
    const now = Date.now()
    register(versionedReg({ createdAt: now - 30 * 24 * 60 * 60 * 1000 }))
    expect(prune(now)).toBe(0)
    expect(get('nf_versioned')).toBeDefined()
    const result = buildNotifyResult(get('nf_versioned')!) as any
    expect(result).toMatchObject({
      request_id: 'hub:instance:card', transport_state: 'applied', version: 3, applied_version: 3,
    })
  })

  test('a partially-written versioned record fails closed instead of being dropped', () => {
    const corrupt = versionedReg() as any
    delete corrupt.feishuUuid
    const original = JSON.stringify({ [corrupt.notifyId]: corrupt })
    writeFileSync(tempFile, original)
    __setStoreFileForTest(tempFile)
    expect(() => loadCallbacks()).toThrow(/lifecycle invalid/)
    expect(readFileSync(tempFile, 'utf8')).toBe(original)
    expect(get(corrupt.notifyId)).toBeUndefined()
  })

  test('tampered durable hashes and top-level buttons fail closed without rewriting the store', () => {
    const desired = {
      project: 'feishu', title: 'ops', text: 'approve?', level: 'info' as const, images: [],
      buttons: [{ id: 'approve', text: '✅ 通过', type: 'primary' as const }],
      allowReply: false, callbackUrl: 'http://127.0.0.1:9999/hook',
    }
    const valid = {
      ...versionedReg({
        requestHash: hash({ version: 3, desired }),
        desiredHash: hash(desired),
        appliedHash: hash(desired),
      }),
      requestVersion: 3,
      requestBody: desired,
      appliedBody: desired,
    }
    for (const tamper of [
      (record: any) => { record.desiredBody = { ...record.desiredBody, text: 'tampered' } },
      (record: any) => { record.buttons = [{ id: 'reject', text: '❌ 拒绝', type: 'danger' }] },
    ]) {
      const record = structuredClone(valid)
      tamper(record)
      const raw = JSON.stringify({ [record.notifyId]: record })
      writeFileSync(tempFile, raw)
      __setStoreFileForTest(tempFile)
      expect(() => loadCallbacks()).toThrow()
      expect(readFileSync(tempFile, 'utf8')).toBe(raw)
    }
  })
})

describe('dispatchCallback', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('2xx ⇒ ok', async () => {
    globalThis.fetch = (async () => new Response('ok', { status: 204 })) as unknown as typeof fetch
    const r = await dispatchCallback(sampleReg(), { id: 'approve', text: '✅ 通过', type: 'primary' }, 'ou_u')
    expect(r.ok).toBe(true)
  })

  test('non-2xx ⇒ !ok with HTTP status in detail', async () => {
    globalThis.fetch = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch
    const r = await dispatchCallback(sampleReg(), { id: 'approve', text: '✅', type: 'primary' }, 'ou_u')
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/500/)
  })

  test('abort (timeout) ⇒ !ok with 超时 detail, never a safe fallback', async () => {
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      // Emulate the AbortController firing inside the dispatcher.
      init?.signal?.dispatchEvent?.(new Event('abort'))
      const e = new Error('aborted')
      ;(e as any).name = 'AbortError'
      throw e
    }) as unknown as typeof fetch
    const r = await dispatchCallback(sampleReg(), { id: 'approve', text: '✅', type: 'primary' }, 'ou_u')
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/超时/)
  })

  test('network error ⇒ !ok with the real message', async () => {
    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED 127.0.0.1:9999')
    }) as unknown as typeof fetch
    const r = await dispatchCallback(sampleReg(), { id: 'approve', text: '✅', type: 'primary' }, 'ou_u')
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/ECONNREFUSED/)
  })

  test('payload shape: notify_id / button carried, no chat or operator identity', async () => {
    let captured: any = null
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body))
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch
    await dispatchCallback(sampleReg({ notifyId: 'nf_shape' }), { id: 'reject', text: '❌', type: 'danger' }, 'ou_op')
    expect(captured.notify_id).toBe('nf_shape')
    expect(captured.message_id).toBe('om_msg')
    expect(captured.chat_id).toBeUndefined()
    expect(captured.project).toBe('feishu')
    expect(captured.button).toEqual({ id: 'reject', text: '❌', type: 'danger' })
    expect(captured.operator).toBeUndefined()
    expect(typeof captured.timestamp).toBe('number')

    await dispatchCallback(sampleReg({ requestId: 'hub:card', appliedVersion: 7 }), {
      id: 'approve', text: '✅', type: 'primary',
    }, 'ou_op')
    expect(captured.version).toBe(7)
  })

  test('text reply payload preserves user text and both message references without inventing a button', async () => {
    let captured: any
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body))
      return new Response('{"text":"收到回复"}', { status: 200 })
    }) as unknown as typeof fetch
    const response = { text: '明天十点\n**保留原文**', message_id: 'om_user', prompt_message_id: 'om_waiting' }
    const result = await dispatchCallback(sampleReg(), response, 'ou_author')
    expect(captured.response).toEqual({ type: 'text', ...response })
    expect(captured.message_id).toBe('om_msg')
    expect(captured.operator).toBeUndefined()
    expect(captured.button).toBeUndefined()
    expect(result.reply).toBe('收到回复')
  })

  test('reply capture: JSON {text} / {reply} / plain text / empty', async () => {
    // JSON {text}
    globalThis.fetch = (async () => new Response(JSON.stringify({ text: '已发布 v1.2.3' }), { status: 200 })) as unknown as typeof fetch
    let r = await dispatchCallback(sampleReg(), { id: 'a', text: 'x', type: 'default' }, 'ou_u')
    expect(r.reply).toBe('已发布 v1.2.3')
    // JSON {reply} alias
    globalThis.fetch = (async () => new Response(JSON.stringify({ reply: 'ok done' }), { status: 200 })) as unknown as typeof fetch
    r = await dispatchCallback(sampleReg(), { id: 'a', text: 'x', type: 'default' }, 'ou_u')
    expect(r.reply).toBe('ok done')
    // plain text body
    globalThis.fetch = (async () => new Response('deployed', { status: 200 })) as unknown as typeof fetch
    r = await dispatchCallback(sampleReg(), { id: 'a', text: 'x', type: 'default' }, 'ou_u')
    expect(r.reply).toBe('deployed')
    // empty body → no reply
    globalThis.fetch = (async () => new Response('', { status: 204 })) as unknown as typeof fetch
    r = await dispatchCallback(sampleReg(), { id: 'a', text: 'x', type: 'default' }, 'ou_u')
    expect(r.reply).toBeUndefined()
    // capped at 500 chars
    const long = 'x'.repeat(800)
    globalThis.fetch = (async () => new Response(long, { status: 200 })) as unknown as typeof fetch
    r = await dispatchCallback(sampleReg(), { id: 'a', text: 'x', type: 'default' }, 'ou_u')
    expect(r.reply?.length).toBe(500)
  })
})

describe('notify text reply store (上游 ae411a6)', () => {
  /** 让持久化必然失败:store 指向"父路径是普通文件"的位置,clearMemory=false 保留内存态。 */
  function breakStoreKeepMemory(): void {
    const blocker = join(tempDir, 'blocker-reply')
    writeFileSync(blocker, 'not a dir')
    __setStoreFileForTest(join(blocker, 'store.json'), false)
  }

  test('setReplyState 落盘 → loadCallbacks 恢复真实回复态(allowReply 一并持久化)', () => {
    register(sampleReg({ notifyId: 'nf_reply_wait', allowReply: true }))
    setReplyState('nf_reply_wait', {
      id: 'reply_wait', openId: 'ou_owner', promptMessageId: 'om_prompt',
      openedAt: Date.now(), status: 'waiting',
    })
    // 模拟 daemon 重启:清内存 → 从盘重载
    __setStoreFileForTest(tempFile)
    // 人员标识不落盘:等待中的提示无法恢复,重启后取消并交由调用方补发过期提示。
    const interrupted = loadCallbacks()
    expect(interrupted.map(r => r.notifyId)).toEqual(['nf_reply_wait'])
    expect(get('nf_reply_wait')?.allowReply).toBe(true)
    expect(get('nf_reply_wait')?.replyState).toMatchObject({
      id: 'reply_wait', promptMessageId: 'om_prompt', status: 'cancelled', cancelReason: 'restart',
    })
    expect(get('nf_reply_wait')?.replyState?.openId).toBeUndefined()
  })

  test('中断的 sending 回复在 loadCallbacks 时标 UNKNOWN,且返回数组只含该中断条目', () => {
    register(sampleReg({ notifyId: 'nf_sending' }))
    register(sampleReg({ notifyId: 'nf_still_waiting' }))
    setReplyState('nf_sending', {
      id: 'reply_s', openId: 'ou_s', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'sending',
      response: { text: '回传中', message_id: 'om_user_s', prompt_message_id: 'om_p' },
    })
    setReplyState('nf_still_waiting', {
      id: 'reply_w', openId: 'ou_w', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'waiting',
    })
    __setStoreFileForTest(tempFile)
    const interrupted = loadCallbacks()
    // 02-02 的 boot 恢复逐条消费这个数组 —— 不能把全部登记混进来
    expect(interrupted.map(r => r.notifyId)).toEqual(['nf_sending', 'nf_still_waiting'])
    const frozen = get('nf_sending')!
    expect(frozen.unknownAt).toBeGreaterThan(0)
    expect(frozen.unknownBy).toEqual({})
    expect(frozen.unknownReason).toBe('服务在文字回复回传期间中断，无法确认是否送达，禁止自动重试')
    expect(get('nf_still_waiting')?.unknownAt).toBeUndefined()
    expect(get('nf_still_waiting')?.replyState?.status).toBe('cancelled')
    expect(get('nf_still_waiting')?.replyState?.cancelReason).toBe('restart')
    // 冻结落盘:再次重启仍是 UNKNOWN,永不自动重放
    __setStoreFileForTest(tempFile)
    loadCallbacks()
    expect(get('nf_sending')?.unknownAt).toBeGreaterThan(0)
  })

  test('setReplyState 写盘失败 → 内存回滚(不留不可见的输入预约)', () => {
    register(sampleReg({ notifyId: 'nf_reply_rb', allowReply: true }))
    breakStoreKeepMemory()
    expect(() => setReplyState('nf_reply_rb', {
      id: 'reply_rb', openId: 'ou_u', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'sending',
      response: { text: 'x', message_id: 'om_user_rb', prompt_message_id: 'om_p' },
    })).toThrow()
    expect(get('nf_reply_rb')?.replyState).toBeUndefined()
    expect(get('nf_reply_rb')?.replyMessageIds).toBeUndefined()
  })

  test('findPendingReply 由真实回复态驱动(不再依赖测试钩子)', () => {
    expect(findPendingReply('oc_chat')).toBe(false)
    register(sampleReg({ notifyId: 'nf_pending_real', allowReply: true }))
    setReplyState('nf_pending_real', {
      id: 'reply_p', openId: 'ou_u', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'waiting',
    })
    expect(findPendingReply('oc_chat')).toBe(true)
    expect(findPendingReply('oc_other')).toBe(false)
    expect(pendingRepliesForChat('oc_chat').map(r => r.notifyId)).toEqual(['nf_pending_real'])
    // 终态(cancelled)不再占用该群输入
    setReplyState('nf_pending_real', {
      id: 'reply_p', openId: 'ou_u', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'cancelled', cancelReason: 'switched',
    })
    expect(findPendingReply('oc_chat')).toBe(false)
    expect(pendingRepliesForChat('oc_chat')).toEqual([])
  })

  test('已 resolved 的记录即使还带 replyState 也不再占用输入', () => {
    register(sampleReg({ notifyId: 'nf_pending_resolved', allowReply: true }))
    setReplyState('nf_pending_resolved', {
      id: 'reply_pr', openId: 'ou_u', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'sending',
    })
    markResolved('nf_pending_resolved', undefined, 'ou_u')
    expect(findPendingReply('oc_chat')).toBe(false)
  })

  test('__setPendingReplyForTest(chatId,false) 清空整集合与该 chat 的真实回复态', () => {
    __setPendingReplyForTest('oc_chat', true)
    expect(findPendingReply('oc_chat')).toBe(true)
    __setPendingReplyForTest('oc_chat', false)
    expect(findPendingReply('oc_chat')).toBe(false)
    // 真实回复态同样被清,连续用例不互相污染
    register(sampleReg({ notifyId: 'nf_hook_clear', allowReply: true }))
    setReplyState('nf_hook_clear', {
      id: 'reply_hc', openId: 'ou_u', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'waiting',
    })
    expect(findPendingReply('oc_chat')).toBe(true)
    __setPendingReplyForTest('oc_chat', false)
    expect(findPendingReply('oc_chat')).toBe(false)
    expect(get('nf_hook_clear')?.replyState).toBeUndefined()
  })

  test('hasReplyMessage 以 message_id 去重(response 与 replyMessageIds 双通道)', () => {
    register(sampleReg({ notifyId: 'nf_dedupe', allowReply: true }))
    expect(hasReplyMessage('oc_chat', 'om_user_1')).toBe(false)
    setReplyState('nf_dedupe', {
      id: 'reply_d', openId: 'ou_u', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'sending',
      response: { text: 'hi', message_id: 'om_user_1', prompt_message_id: 'om_p' },
    })
    expect(hasReplyMessage('oc_chat', 'om_user_1')).toBe(true)
    expect(get('nf_dedupe')?.replyMessageIds).toEqual(['om_user_1'])
    // 跨群不串号;重复写入同一 message_id 不膨胀
    expect(hasReplyMessage('oc_other', 'om_user_1')).toBe(false)
    setReplyState('nf_dedupe', {
      id: 'reply_d', openId: 'ou_u', promptMessageId: 'om_p',
      openedAt: Date.now(), status: 'failed',
      response: { text: 'hi', message_id: 'om_user_1', prompt_message_id: 'om_p' },
    })
    expect(get('nf_dedupe')?.replyMessageIds).toEqual(['om_user_1'])
  })

  test('文本回复载荷形状:dispatchCallback 发 response 对象(an invention-free button 缺席)', async () => {
    const originalFetch = globalThis.fetch
    try {
      let captured: any = null
      globalThis.fetch = (async (_input: any, init?: RequestInit) => {
        captured = JSON.parse(String(init?.body))
        return new Response('ok', { status: 200 })
      }) as unknown as typeof fetch
      await dispatchCallback(sampleReg({ notifyId: 'nf_text' }), {
        text: '好的', message_id: 'om_user_9', prompt_message_id: 'om_prompt_1',
      }, 'ou_op')
      expect(captured.notify_id).toBe('nf_text')
      expect(captured.response).toEqual({
        type: 'text', text: '好的', message_id: 'om_user_9', prompt_message_id: 'om_prompt_1',
      })
      expect('button' in captured).toBe(false)
      expect(captured.operator).toBeUndefined()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('markResolved(undefined) 后 buildNotifyResult 输出 response 文本 + reply.status=resolved(无 button)', () => {
    register(sampleReg({ notifyId: 'nf_text_done', allowReply: true }))
    setReplyState('nf_text_done', {
      id: 'reply_t', openId: 'ou_owner', promptMessageId: 'om_prompt',
      openedAt: Date.now(), status: 'sending',
      response: { text: '已确认', message_id: 'om_user', prompt_message_id: 'om_prompt' },
    })
    markResolved('nf_text_done', undefined, 'ou_owner')
    const r = buildNotifyResult(get('nf_text_done')!) as any
    expect(r.resolved).toBe(true)
    expect(r.unknown).toBe(false)
    expect(r.button).toBeUndefined()
    expect(r.response).toEqual({
      type: 'text', text: '已确认', message_id: 'om_user', prompt_message_id: 'om_prompt',
    })
    expect(r.reply).toEqual({
      status: 'resolved', prompt_message_id: 'om_prompt',
    })
    expect(get('nf_text_done')?.resolvedBy).toEqual({})
  })
})
