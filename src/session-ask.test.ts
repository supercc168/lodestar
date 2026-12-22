import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { addedReactions, resetFeishuMock, sentRawTexts, urgentPushes } from './feishu-test-mock'
import { AgyAnswerNotRepresentableError } from './agy-process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sentTexts } from './feishu-test-mock'
import * as cardkit from './cardkit'
import * as feishu from './feishu'
import { ELEMENTS } from './cards'
import { addTool, completeTool } from './session-tools'
import { onPermissionDecision, paintPermission, renderPermission } from './session-permission'
import { askBlockReason, askRenderState, onAskAnswer, onAskMessageAnswer, refreshPendingAsks } from './session-ask'
import { __setPendingReplyForTest, __setStoreFileForTest, get, register, setReplyState } from './notify-callbacks'
import type { Session } from './session'

let dir: string
let panels: Map<string, any>
let restore: Array<() => void>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lodestar-ask-priority-'))
  __setStoreFileForTest(join(dir, 'callbacks.json'))
  resetFeishuMock()
  panels = new Map()
  const add = spyOn(cardkit, 'addElement').mockImplementation(async (_id: string, element: any) => {
    panels.set(element.element_id, element)
  })
  const replace = spyOn(cardkit, 'replaceElement').mockImplementation(async (_id: string, elementId: string, element: any) => {
    panels.set(elementId, element)
  })
  const settings = spyOn(cardkit, 'patchSettings').mockResolvedValue(undefined)
  const summary = spyOn(cardkit, 'cancelSummary').mockImplementation(() => {})
  // Production registers every turn card right after sendCard; the checked
  // panel writes refuse to touch an unregistered card.
  cardkit.recordCardCreated('card_ask', 1)
  restore = [() => add.mockRestore(), () => replace.mockRestore(), () => settings.mockRestore(), () => summary.mockRestore()]
})
afterEach(async () => {
  await new Promise<void>(resolve => setImmediate(resolve))
  __setPendingReplyForTest('oc_ask', false)
  for (const undo of restore.reverse()) undo()
  __setStoreFileForTest(join(dir, 'callbacks.json'))
  rmSync(dir, { recursive: true, force: true })
})

function harness(provider: 'codex' | 'claude' | 'dsh' = 'codex') {
  const answers: Array<{ requestId: string; decision: string; options: any }> = []
  const userMessages: Array<{ text: string; user: string; msgId: string }> = []
  const s = {
    chatId: 'oc_ask', sessionName: 'ask-priority', status: 'working',
    pendingAsks: new Map(), pendingPermissions: new Map(),
    currentTurn: {
      cardId: 'card_ask', messageId: 'om_turn', userOpenId: 'ou_owner', provider,
      toolCount: 0, toolByUseId: new Map(), toolBatches: new Map(), openBatchI: null,
    },
    observeWatchdogToolStart: () => {},
    observeWatchdogToolResult: () => {},
    observeToolFailureLoop: () => {},
    maybeMidTurnRotate: () => {},
    startWorkingFooter: () => {},
    startThinkingFooter: () => {},
    hasPendingAgentTool: () => false,
    finalizeCurrentAssistantSegment: () => {},
    proc: {
      provider,
      sendPermissionResponse: (requestId: string, decision: string, options: any) => {
        answers.push({ requestId, decision, options })
      },
    },
    onUserMessage: async (text: string, _files: any[], user: string, msgId: string) => {
      userMessages.push({ text, user, msgId })
    },
  } as unknown as Session
  const add = (id: string, text: string) => {
    const input = { questions: [{ question: text, options: [{ label: 'A' }, { label: 'B' }] }] }
    addTool(s, {} as any, id, 'AskUserQuestion', input)
    renderPermission(s, { request_id: `permission_${id}`, tool_use_id: id, tool_name: 'AskUserQuestion', input })
  }
  return { s, answers, userMessages, add }
}

function startReply() {
  register({
    notifyId: 'nf_ask_priority', callbackUrl: '', chatId: 'oc_ask', messageId: 'om_notify',
    project: 'ops', title: '回复', text: '请输入', level: 'info', imageKeys: [], buttons: [], allowReply: true,
    createdAt: Date.now(), replyState: {
      id: 'reply', openId: 'ou_owner', promptMessageId: 'om_prompt', openedAt: Date.now(), status: 'waiting',
    },
  })
}

function endReply() {
  setReplyState('nf_ask_priority', { ...get('nf_ask_priority')!.replyState!, status: 'cancelled' })
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve))
const flushAnnouncements = flush

describe('AskUserQuestion 输入优先级(ae411a6 拆摘)', () => {
  test('排队中的提问不可作答,队首答完后恢复可交互', async () => {
    const h = harness()
    h.add('first', '先选择区域')
    h.add('second', '再选择环境')
    await flush()
    expect(panels.get(ELEMENTS.tool(1)).header.title.content).toBe('⏳ 提问排队中')
    expect(await onAskAnswer(h.s, 'second', 0, 1, 'ou_owner')).toBe(false)
    expect(h.answers).toHaveLength(0)
    expect(await onAskAnswer(h.s, 'first', 0, 0, 'ou_owner')).toBe(true)
    await flush()
    expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('✅ 已回答 · 1/1')
    expect(JSON.stringify(panels.get(ELEMENTS.tool(1)))).toContain('interactive_container')
    expect(h.answers[0]).toMatchObject({ requestId: 'permission_first', decision: 'allow' })
  })

  test('askRenderState/askBlockReason 区分队首与排队,排队面板收起', async () => {
    const h = harness()
    h.add('first', '先选择区域')
    h.add('second', '再选择环境')
    await flush()
    expect(askRenderState(h.s, 'first').waitingFor).toBeUndefined()
    expect(askRenderState(h.s, 'second').waitingFor).toBe('question')
    expect(askBlockReason(h.s, 'first')).toBeNull()
    expect(askBlockReason(h.s, 'second')).toContain('请先回答当前问题')
    const panel = panels.get(ELEMENTS.tool(1)) as any
    expect(panel.expanded).toBe(false)
    expect(JSON.stringify(panel)).not.toContain('interactive_container')
  })

  test('通知回复进行中,文本落到提问上回明确提示且不记账', async () => {
    const h = harness()
    h.add('first', '继续吗')
    __setPendingReplyForTest('oc_ask', true)
    await onAskMessageAnswer(h.s, 'hello', 'ou_owner', 'om_x')
    expect(sentTexts).toContain('请先完成或取消通知回复，再回答 Agent 的提问。这条文字未提交，请稍后重新发送。')
    const pending = [...h.s.pendingAsks.values()][0] as any
    expect(pending.answers).toEqual({})
    expect(pending.answered.size).toBe(0)
  })

  test('requestId 缺失的僵尸 ask 被丢弃并把消息当普通 user message 重处理', async () => {
    const h = harness()
    h.s.pendingAsks.set('zombie', {
      questions: [{ question: 'q', options: [] }], i: 0,
      answers: {}, answered: new Map(), currentIdx: undefined,
    })
    await onAskMessageAnswer(h.s, 'hello', 'ou_owner', 'om_z')
    expect(h.s.pendingAsks.has('zombie')).toBe(false)
    expect(h.userMessages).toHaveLength(1)
    expect(h.userMessages[0].text).toBe('hello')
  })

  test('requestId 已 park 的瞬态 ask 被忽略(不删不重处理)', async () => {
    const h = harness()
    h.s.pendingAsks.set('parked', {
      questions: [{ question: 'q', options: [] }], i: 0, requestId: 'req_1',
      answers: {}, answered: new Map(), currentIdx: undefined,
    })
    await onAskMessageAnswer(h.s, 'hello', 'ou_owner', 'om_z')
    expect(h.s.pendingAsks.has('parked')).toBe(true)
    expect(h.userMessages).toHaveLength(0)
  })

  test('队首已答完未 finalize、后方有活提问时,文本落活提问而非误判僵尸(WR-01)', async () => {
    const h = harness()
    // 先加 first,不走 renderPermission —— 模拟快点击窗口:can_use_tool 还没来
    const input1 = { questions: [{ question: '先选择区域', options: [{ label: 'A' }, { label: 'B' }] }] }
    addTool(h.s, {} as any, 'first', 'AskUserQuestion', input1)
    await flush()
    expect(await onAskAnswer(h.s, 'first', 0, 0, 'ou_owner')).toBe(true)
    // 后方再来一条活提问
    const input2 = { questions: [{ question: '再选择环境', options: [{ label: 'A' }, { label: 'B' }] }] }
    addTool(h.s, {} as any, 'second', 'AskUserQuestion', input2)
    await flush()
    // 文本应落到 second,而不是把队首当僵尸删掉重处理
    await onAskMessageAnswer(h.s, 'hello', 'ou_owner', 'om_x')
    expect(h.s.pendingAsks.has('first')).toBe(true)
    expect(h.userMessages).toHaveLength(0)
    const second = h.s.pendingAsks.get('second') as any
    expect(second.answers['再选择环境']).toBe('hello')
  })

  test('通知回复进行中提问整体等待且不推送(先置回复中、再加提问)', async () => {
    const h = harness()
    __setPendingReplyForTest('oc_ask', true)
    h.add('first', '继续吗')
    await flush()
    refreshPendingAsks(h.s)
    await flush()
    expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('⏳ 等待通知回复完成')
    expect(JSON.stringify([...panels.values()])).not.toContain('interactive_container')
    expect(urgentPushes).toHaveLength(0)
  })

  test('回复结束后恢复可交互并恰好推送一次', async () => {
    const h = harness()
    __setPendingReplyForTest('oc_ask', true)
    h.add('first', '继续吗')
    await flush()
    __setPendingReplyForTest('oc_ask', false)
    refreshPendingAsks(h.s)
    await flush()
    expect(JSON.stringify(panels.get(ELEMENTS.tool(0)))).toContain('interactive_container')
    expect(urgentPushes).toHaveLength(1)
  })

  test('延迟推送不越过回复、不重复推(announcementVersion 作废在途)', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    spyOn(cardkit, 'patchSettings').mockImplementation(async () => { await gate })
    const h = harness()
    h.add('first', '继续吗')
    __setPendingReplyForTest('oc_ask', true)
    refreshPendingAsks(h.s)
    __setPendingReplyForTest('oc_ask', false)
    refreshPendingAsks(h.s)
    release()
    await flush()
    expect(urgentPushes).toHaveLength(1)
  })

  test('每题只在成为可答时推送一次,重复刷新不重复推', async () => {
    const h = harness()
    h.add('first', '先选择区域')
    h.add('second', '再选择环境')
    await flush()
    expect(urgentPushes).toHaveLength(1)
    refreshPendingAsks(h.s)
    await flush()
    expect(urgentPushes).toHaveLength(1)
    expect(await onAskAnswer(h.s, 'first', 0, 0, 'ou_owner')).toBe(true)
    await flush()
    expect(urgentPushes).toHaveLength(2)
  })
})

describe('question presentation and backend handshakes', () => {
  test('a rejected question remains answerable in chat and queued questions wait their turn', async () => {
    const h = harness('claude')
    const add = spyOn(cardkit, 'addElementChecked').mockResolvedValue(false)
    const replace = spyOn(cardkit, 'replaceElementChecked').mockResolvedValue(false)
    restore.push(() => add.mockRestore(), () => replace.mockRestore())
    h.add('first', '选择区域')
    h.add('second', '选择环境')
    await flushAnnouncements()
    expect(sentRawTexts).toHaveLength(1)
    expect(sentRawTexts[0]).toContain('选择区域')
    expect(sentRawTexts[0]).toContain('· A')
    expect(sentRawTexts[0]).toContain('· B')
    expect(sentRawTexts[0]).toContain('请直接在群里回复答案')
    refreshPendingAsks(h.s)
    await flushAnnouncements()
    expect(sentRawTexts).toHaveLength(1)
    await onAskMessageAnswer(h.s, 'A', 'ou_owner', 'om_answer')
    await flushAnnouncements()
    expect(sentRawTexts.filter(text => text.includes('选择环境'))).toHaveLength(1)
    expect(sentRawTexts.filter(text => text.includes('请勿重复提交'))).toHaveLength(1)
    expect(h.answers).toHaveLength(1)
    expect(h.answers[0]!.options.updatedInput.answers).toEqual({ '选择区域': 'A' })
  })

  test('a delayed failure cannot overwrite a more recent question or send the stale prompt', async () => {
    const h = harness('codex')
    let release!: () => void
    const wait = new Promise<boolean>(resolve => { release = () => resolve(false) })
    const replace = spyOn(cardkit, 'replaceElementChecked').mockReturnValueOnce(wait).mockResolvedValue(true)
    restore.push(() => replace.mockRestore())
    const input = { questions: ['地点', '时间', '人数'].map(question => ({ question, options: [{ label: 'A' }] })) }
    addTool(h.s, h.s.proc as any, 'several', 'AskUserQuestion', input)
    await onAskAnswer(h.s, 'several', 0, 0, 'ou_owner')
    await onAskAnswer(h.s, 'several', 1, 0, 'ou_owner')
    release()
    await flushAnnouncements()
    expect(sentRawTexts).toHaveLength(0)
    expect(replace).toHaveBeenCalledTimes(2)
  })

  test('a question invisible on both channels is declined so further messages are not mistaken for answers', async () => {
    const h = harness('dsh')
    const add = spyOn(cardkit, 'addElementChecked').mockResolvedValue(false)
    const send = spyOn(feishu, 'sendTextRaw').mockResolvedValue(null)
    restore.push(() => add.mockRestore(), () => send.mockRestore())
    h.add('invisible', '选择区域')
    await flushAnnouncements()
    expect(h.answers.map(answer => answer.decision)).toEqual(['deny'])
    expect(h.s.pendingPermissions.size).toBe(0)
    expect(h.s.pendingAsks.size).toBe(0)
    expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('❌ 提问已取消')
  })

  test('an invisible question releases chat input even if the backend cannot accept the denial', async () => {
    const h = harness('dsh')
    const add = spyOn(cardkit, 'addElementChecked').mockResolvedValue(false)
    const send = spyOn(feishu, 'sendTextRaw').mockResolvedValue(null)
    restore.push(() => add.mockRestore(), () => send.mockRestore())
    h.s.proc!.sendPermissionResponse = () => { throw new Error('backend closed') }
    h.add('invisible', '选择区域')
    await flushAnnouncements()
    expect(h.s.pendingAsks.size).toBe(0)
    expect(h.s.pendingPermissions.size).toBe(0)
    expect(JSON.stringify(panels.get(ELEMENTS.tool(0)))).toContain('拒绝请求也未送达')
  })

  test('a cancelled question loses its buttons and releases the next question, with no synthetic response', async () => {
    const h = harness('dsh')
    h.add('first', '选择区域')
    h.add('second', '选择环境')
    completeTool(h.s, h.s.proc as any, 'first', 'Question cancelled', true)
    await flushAnnouncements()
    expect(h.answers).toHaveLength(0)
    expect(h.s.pendingPermissions.has('permission_first')).toBe(false)
    expect(h.s.pendingAsks.has('first')).toBe(false)
    expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('❌ 提问已取消')
    expect(JSON.stringify(panels.get(ELEMENTS.tool(0)))).not.toContain('interactive_container')
    expect(JSON.stringify(panels.get(ELEMENTS.tool(1)))).toContain('interactive_container')
  })

  test('a missing options array means a text question while an invalid question is never allowed with empty answers', async () => {
    const h = harness('dsh')
    const input = { questions: [{ question: '备注' }] }
    addTool(h.s, h.s.proc as any, 'free', 'AskUserQuestion', input)
    renderPermission(h.s, { request_id: 'free', tool_use_id: 'free', tool_name: 'AskUserQuestion', input })
    await onAskMessageAnswer(h.s, '说明', 'ou_owner', 'om_reply')
    expect(h.answers[0]!.options.updatedInput.answers).toEqual({ '备注': '说明' })
    addTool(h.s, h.s.proc as any, 'broken', 'AskUserQuestion', { questions: [null] })
    renderPermission(h.s, { request_id: 'broken', tool_use_id: 'broken', tool_name: 'AskUserQuestion', input: {} })
    expect(h.answers.map(answer => answer.decision)).toEqual(['allow', 'deny'])
    expect(h.s.pendingAsks.size).toBe(0)
  })

  function requestApproval(s: Session): void {
    const input = { command: 'echo OK' }
    s.currentTurn!.toolByUseId.set('tool', { name: 'Bash', input, i: 1 })
    renderPermission(s, { request_id: 'request', tool_use_id: 'tool', tool_name: 'Bash', input })
  }

  test('an approval with no visible buttons is denied once and clears the blocked state', async () => {
    const h = harness('codex')
    const replace = spyOn(cardkit, 'replaceElementChecked').mockResolvedValue(false)
    restore.push(() => replace.mockRestore())
    requestApproval(h.s)
    await flushAnnouncements()
    expect(h.answers).toEqual([{ requestId: 'request', decision: 'deny', options: { denyMessage: '飞书未能显示审批按钮' } }])
    expect(h.s.pendingPermissions.size).toBe(0)
    expect(h.s.status).toBe('working')
    expect(sentRawTexts.join('\n')).toContain('已拒绝本次')
    expect((await onPermissionDecision(h.s, 'request', 'allow', 'ou_owner')).ok).toBe(false)
    expect(h.answers).toHaveLength(1)
  })

  test.each([true, false])('a failed approval write cannot reject an approval visible on another page (old page succeeded=%s)', async oldLanded => {
    const h = harness('codex')
    const replace = spyOn(cardkit, 'replaceElementChecked').mockResolvedValue(oldLanded)
    const add = spyOn(cardkit, 'addElementChecked').mockResolvedValue(!oldLanded)
    restore.push(() => replace.mockRestore(), () => add.mockRestore())
    let release!: () => void
    h.s.currentTurn!.rotating = new Promise<void>(resolve => { release = resolve })
    requestApproval(h.s)
    await flushAnnouncements()
    h.s.currentTurn!.cardId = 'next_page'
    paintPermission(h.s, 'request', ELEMENTS.footer)
    release()
    await flushAnnouncements()
    expect(h.answers).toHaveLength(0)
    expect(h.s.pendingPermissions.size).toBe(1)
    expect((await onPermissionDecision(h.s, 'request', 'allow', 'ou_owner')).ok).toBe(true)
    expect(h.answers.map(answer => answer.decision)).toEqual(['allow'])
  })

  test('a blocked-answer notice failure retains Feishu diagnostics without submitting the answer', async () => {
    const h = harness('codex')
    startReply()
    h.add('first', '先选择区域')
    const send = spyOn(feishu, 'sendText').mockImplementation(async (_chatId, _text, onFailure) => {
      onFailure?.({ code: 230002, msg: 'message rejected', log_id: 'ask-notice-log' })
      return null
    })
    restore.push(() => send.mockRestore())
    await expect(onAskMessageAnswer(h.s, '回答', 'ou_owner', 'om_answer'))
      .rejects.toThrow('code=230002 message=message rejected log_id=ask-notice-log')
    expect(h.answers).toHaveLength(0)
    expect(h.s.pendingAsks.get('first')!.currentIdx).toBe(0)
  })

  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    test(`${provider}: notification input defers question controls and alerts; completion activates one question at a time`, async () => {
      const h = harness(provider)
      startReply()
      h.add('first', '先选择区域')
      h.add('second', '再选择环境')
      await flushAnnouncements()
      expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('⏳ 等待通知回复完成')
      expect(JSON.stringify([...panels.values()])).not.toContain('interactive_container')
      expect(urgentPushes).toHaveLength(0)
      expect(await onAskAnswer(h.s, 'first', 0, 0, 'ou_owner')).toBe(false)
      expect(h.answers).toHaveLength(0)

      endReply()
      refreshPendingAsks(h.s)
      await flushAnnouncements()
      expect(JSON.stringify(panels.get(ELEMENTS.tool(0)))).toContain('interactive_container')
      expect(panels.get(ELEMENTS.tool(1)).header.title.content).toBe('⏳ 提问排队中')
      expect(urgentPushes).toHaveLength(1)
      expect(await onAskAnswer(h.s, 'second', 0, 1, 'ou_owner')).toBe(false)

      expect(await onAskAnswer(h.s, 'first', 0, 0, 'ou_owner')).toBe(true)
      await flushAnnouncements()
      expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('✅ 已回答 · 1/1')
      expect(JSON.stringify(panels.get(ELEMENTS.tool(1)))).toContain('interactive_container')
      expect(urgentPushes).toHaveLength(2)
      expect(h.answers[0]).toMatchObject({ requestId: 'permission_first', decision: 'allow', options: {
        updatedInput: { questions: [{ question: '先选择区域' }], answers: { '先选择区域': 'A' } },
      } })
    })
  }

  test('an answer Antigravity cannot carry declines the question: the panel says it was not delivered instead of ✅ and the chat is told why', async () => {
    const h = harness('claude')
    const responses: Array<[string, string, any]> = []
    const reason = '「选哪个？」只能从选项中选择，没有自由回答：丙'
    Object.assign(h.s, {
      backendLabel: () => 'Antigravity',
      proc: { provider: 'agy', sendPermissionResponse: (requestId: string, decision: string, options: any) => {
        if (decision === 'allow') throw new AgyAnswerNotRepresentableError(reason)
        responses.push([requestId, decision, options])
      } },
    })
    h.add('only', '选哪个？')
    await flushAnnouncements()
    await onAskMessageAnswer(h.s, '丙', 'ou_owner', 'om_answer')
    await flushAnnouncements()
    const panel = panels.get(ELEMENTS.tool(0))
    expect(panel.header.title.content).toBe('❌ 回答未送达 · 1/1')
    expect(JSON.stringify(panel.elements)).toContain(`**未送达**：${reason}；已拒绝该提问`)
    expect(JSON.stringify(panel.elements)).not.toContain('✅')
    expect(responses).toEqual([['permission_only', 'deny', { denyMessage: `回答未送达：${reason}` }]])
    expect(h.s.pendingAsks.size).toBe(0)
    expect(h.s.pendingPermissions.size).toBe(0)
    expect(h.s.currentTurn!.toolByUseId.get('only')).toMatchObject({ isError: true, output: `回答未送达：${reason}` })
    expect(sentRawTexts).toEqual([`⚠️ Antigravity 回答未送达，已拒绝该提问：${reason}`])
    // 没交给后端的回答不打 ✅ 表情。
    expect(addedReactions).toEqual([])
  })

  test('opening a reply suspends an already visible question and later restores it', async () => {
    const h = harness('codex')
    h.add('first', '继续吗')
    await flushAnnouncements()
    expect(urgentPushes).toHaveLength(1)
    startReply()
    refreshPendingAsks(h.s)
    expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('⏳ 等待通知回复完成')
    endReply()
    refreshPendingAsks(h.s)
    await flushAnnouncements()
    expect(JSON.stringify(panels.get(ELEMENTS.tool(0)))).toContain('interactive_container')
    expect(urgentPushes).toHaveLength(2)
  })

  test('a delayed question alert cannot overtake a reply or duplicate the resumed alert', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    spyOn(cardkit, 'patchSettings').mockImplementation(async () => { await gate })
    const h = harness('codex')
    h.add('first', '继续吗')
    startReply()
    refreshPendingAsks(h.s)
    endReply()
    refreshPendingAsks(h.s)
    release()
    await flushAnnouncements()
    expect(urgentPushes).toHaveLength(1)
  })
})
