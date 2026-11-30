import { describe, expect, test } from 'bun:test'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { Readable } from 'node:stream'
// Register the shared ./feishu mock so importing ./notify doesn't drag
// in real config.toml / tenant-token code (keeps this test hermetic).
import './feishu-test-mock'

import {
  buildNotifyCard,
  buildNotifyReplyCard,
  dispatchNotifyRequest,
  handleNotifyRequest,
  isCrossOriginBrowserRequest,
  parseButtons,
  parseCallbackUrl,
  startNotifyServer,
} from './notify'
import { get as getNotifyCallback } from './notify-callbacks'
import { FeishuRequestError } from './feishu-retry'

describe('notification HTTP input', () => {
  async function invoke(chunks: Buffer[], path = '/notify', transport: Partial<NonNullable<Parameters<typeof handleNotifyRequest>[2]>> = {}) {
    const req = Readable.from(chunks) as IncomingMessage
    req.method = path === '/notify' ? 'POST' : 'GET'
    req.url = path
    req.headers = { host: '[' }
    let body = ''
    const sent: any[] = []
    const res = { statusCode: 200, setHeader() {}, end(value: string) { body = value } } as unknown as ServerResponse
    await handleNotifyRequest(req, res, {
      sanitizeSessionName: name => name,
      chatIdForSession: () => 'oc_test',
      uploadImageKey: async () => 'img_test',
      sendCard: async (_chatId, card) => { sent.push(card); return 'om_test' },
      ...transport,
    })
    return { status: res.statusCode, body, sent }
  }

  test('preserves Chinese and emoji split across arbitrary request chunks', async () => {
    const bytes = Buffer.from(JSON.stringify({ project: '通知', text: '构建完成 🎉' }))
    const result = await invoke([...bytes].map(byte => Buffer.from([byte])))
    expect(result.status).toBe(200)
    expect(JSON.stringify(result.sent)).toContain('构建完成 🎉')
    expect(JSON.stringify(result.sent)).not.toContain('\uFFFD')
  })

  test('success response never echoes the bound conversation id', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done',
      buttons: [{ id: 'ok', text: 'OK' }] }))])
    expect(result.status).toBe(200)
    const body = JSON.parse(result.body)
    expect(body.ok).toBe(true)
    expect(body.message_id).toBe('om_test')
    expect(body.chat_id).toBeUndefined()
    expect(result.body).not.toContain('oc_test')
    expect(typeof body.notify_id).toBe('string')
  })

  test('rejects oversized input and malformed result IDs before sending cards', async () => {
    const oversized = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'x'.repeat(4 * 1024 * 1024) }))])
    expect(oversized.status).toBe(413)
    expect(oversized.sent).toEqual([])
    expect((await invoke([], '/notify/result/%ZZ')).status).toBe(400)
  })

  test('send rejection exposes Feishu diagnostics without serializing SDK request credentials', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done' }))], '/notify', {
      sendCard: async (_chatId, _card, onFailure) => {
        onFailure?.({
          message: 'Request failed with status code 400',
          response: { data: { code: 300121, msg: 'Failed to replace element', error: { log_id: 'notify-log-123' } } },
          config: { headers: { Authorization: 'Bearer secret-not-for-response' } },
        })
        return null
      },
    })
    expect(result.status).toBe(502)
    expect(result.body).toContain('code=300121 message=Failed to replace element log_id=notify-log-123')
    expect(result.body).not.toContain('secret-not-for-response')
    expect(result.body).not.toContain('see daemon log')
  })

  test('send rejection redacts conversation/message ids, emails and paths like Agent diagnostics', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done' }))], '/notify', {
      sendCard: async (_chatId, _card, onFailure) => {
        onFailure?.({ response: { data: { code: 230002, error: { log_id: 'notify-log-456' },
          msg: 'bot not in chat oc_0123456789abcdef0123 for om_0123456789abcdef0123 owner alice@corp.example user ou_0123456789abcdef0123456789abcdef file /home/alice/alpha-team/a.png' } } })
        return null
      },
    })
    expect(result.status).toBe(502)
    expect(result.body).toBe('feishu sendCard failed: code=230002 message=bot not in chat <id> for <id> owner <email> user … file <path> log_id=notify-log-456')
  })

  test('unreported send diagnostics remain explicitly missing', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done' }))], '/notify', {
      sendCard: async () => null,
    })
    expect(result.status).toBe(502)
    expect(result.body).toContain('code=MISS message=MISS log_id=MISS')
  })

  test('upload diagnostics remain visible in the notification after an image upload fails', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done', images: ['/abs/report.png'] }))], '/notify', {
      uploadImageKey: async (_path, onFailure) => {
        onFailure?.({ code: 234001, msg: 'invalid image <at id=all>all</at>', log_id: 'upload-log-123' })
        return null
      },
    })
    expect(result.status).toBe(200)
    const content = JSON.stringify(result.sent)
    expect(content).toContain('图片上传失败: /abs/report.png')
    expect(content).toContain('code=234001 message=invalid image')
    expect(content).toContain('log_id=upload-log-123')
    expect(content).not.toContain('<at id=all>')
  })

  test('HTTP error boundary exposes known Feishu failures and keeps other internal errors private', async () => {
    for (const [error, expected] of [
      [new FeishuRequestError('upload failed', 400, 234001, undefined, 'boundary-log', 'invalid image'), 'code=234001 message=invalid image log_id=boundary-log'],
      [new FeishuRequestError('send failed', 400, 230002, undefined, 'boundary-log',
        'chat oc_0123456789abcdef0123 user ou_0123456789abcdef0123456789abcdef mail a@corp.example at /srv/alpha-team'),
      'code=230002 message=chat <id> user … mail <email> at <path> log_id=boundary-log'],
      [new Error('internal secret'), 'internal error'],
    ] as const) {
      const server = startNotifyServer({ bind: '127.0.0.1', port: 0, extraHandler: async () => { throw error } })!
      await once(server, 'listening')
      const address = server.address() as import('node:net').AddressInfo
      try {
        const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request({ host: '127.0.0.1', port: address.port, path: '/notify' }, res => {
            let body = ''
            res.setEncoding('utf8')
            res.on('data', chunk => { body += chunk })
            res.on('end', () => resolve({ status: res.statusCode!, body }))
          })
          req.on('error', reject)
          req.end()
        })
        expect(result).toEqual({ status: 500, body: expected })
      } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
    }
  })

  test('browser cross-origin requests are rejected before any route runs; local callers are unaffected', async () => {
    expect(isCrossOriginBrowserRequest({})).toBe(false)
    for (const origin of ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]:9000']) {
      expect(isCrossOriginBrowserRequest({ origin })).toBe(false)
    }
    for (const origin of ['https://evil.example', 'null', '', 'not a url', 'http://localhost.evil.example']) {
      expect(isCrossOriginBrowserRequest({ origin })).toBe(true)
    }
    expect(isCrossOriginBrowserRequest({ origin: 'http://localhost:3000', 'sec-fetch-site': 'cross-site' })).toBe(true)
    expect(isCrossOriginBrowserRequest({ origin: 'http://localhost:3000', 'sec-fetch-site': 'same-site' })).toBe(false)

    let routed = 0
    const server = startNotifyServer({ bind: '127.0.0.1', port: 0,
      extraHandler: async (_req, res) => { routed++; res.end('handled'); return true },
    })!
    await once(server, 'listening')
    const address = server.address() as import('node:net').AddressInfo
    const send = (headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: address.port, path: '/notify', method: 'POST', headers }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, body }))
      })
      req.on('error', reject)
      req.end('{"project":"demo","text":"x"}')
    })
    try {
      // What a web page's no-preflight fetch(url, { method: 'POST', mode: 'no-cors' }) sends.
      expect(await send({ 'content-type': 'text/plain;charset=UTF-8', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }))
        .toEqual({ status: 403, body: 'cross-origin requests are not accepted' })
      expect(await send({ 'content-type': 'text/plain;charset=UTF-8', origin: 'null' })).toMatchObject({ status: 403 })
      expect(routed).toBe(0)
      expect(await send({ 'content-type': 'application/json' })).toEqual({ status: 200, body: 'handled' })
      expect(await send({ 'content-type': 'application/json', origin: 'http://localhost:5173' })).toEqual({ status: 200, body: 'handled' })
      expect(routed).toBe(2)
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  })

  test('a malformed Host cannot escape the listener error boundary', async () => {
    const server = startNotifyServer({ bind: '127.0.0.1', port: 0,
      extraHandler: async (_req, res, url) => { res.end(url.pathname); return true },
    })!
    await once(server, 'listening')
    const address = server.address() as import('node:net').AddressInfo
    try {
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: address.port, path: '/health', headers: { host: '[' } }, res => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', chunk => { body += chunk })
          res.on('end', () => resolve({ status: res.statusCode!, body }))
        })
        req.on('error', reject)
        req.end()
      })
      expect(result).toEqual({ status: 200, body: '/health' })
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  })
})

function cardBody(card: any): any[] {
  return (card as any).body.elements as any[]
}
function findButtonValues(card: any): any[] {
  const out: any[] = []
  for (const el of cardBody(card)) {
    if (el.tag === 'column_set') {
      for (const col of el.columns) {
        for (const e of col.elements) {
          if (e.tag === 'button') out.push(e)
        }
      }
    }
  }
  return out
}

describe('buildNotifyCard', () => {
  test('plain card has no button row and empty config', () => {
    const card: any = buildNotifyCard({ title: 'ops', text: 'hi', level: 'info' })
    expect(card.schema).toBe('2.0')
    expect(card.config).toEqual({})
    expect(card.header.template).toBe('blue')
    expect(findButtonValues(card)).toHaveLength(0)
    const tags = cardBody(card).map((e: any) => e.tag)
    expect(tags).toContain('markdown')
    expect(tags).toContain('hr')
  })

  test('level drives template/emoji', () => {
    const err = buildNotifyCard({ title: 't', text: 'x', level: 'error' }) as any
    expect(err.header.template).toBe('red')
    expect(err.header.title.content).toContain('❌')
    const warn = buildNotifyCard({ title: 't', text: 'x', level: 'warn' }) as any
    expect(warn.header.template).toBe('yellow')
  })

  test('buttons stack one-per-row (single full-width column) with routing value + update_multi', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'approve?', level: 'info',
      notifyId: 'nf_abc',
      buttons: [
        { id: 'approve', text: '✅ 通过本次部署并继续', type: 'primary' },
        { id: 'reject', text: '❌ 拒绝并打回', type: 'danger' },
      ],
    })
    expect(card.config).toEqual({ update_multi: true })
    // Exactly one column_set with exactly one full-width column → every
    // button owns its own row, however many there are.
    const columnSets = cardBody(card).filter((e: any) => e.tag === 'column_set')
    expect(columnSets).toHaveLength(1)
    expect(columnSets[0].columns).toHaveLength(1)
    expect(columnSets[0].columns[0].width).toBe('weighted')
    const btns = columnSets[0].columns[0].elements
    expect(btns).toHaveLength(2)
    expect(btns[0].type).toBe('primary')
    expect(btns[0].text.content).toBe('✅ 通过本次部署并继续')
    expect(btns[0].behaviors[0].value).toEqual({
      kind: 'notify_callback', notify_id: 'nf_abc', button_id: 'approve',
    })
    expect(btns[1].behaviors[0].value).toEqual({
      kind: 'notify_callback', notify_id: 'nf_abc', button_id: 'reject',
    })
  })

  test('many buttons (8) all stack — no count cap', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'pick one', level: 'info',
      notifyId: 'nf_many',
      buttons: Array.from({ length: 8 }, (_, i) => ({ id: `b${i}`, text: `opt${i}`, type: 'default' as const })),
    })
    const cs = cardBody(card).filter((e: any) => e.tag === 'column_set')[0]
    expect(cs.columns[0].elements).toHaveLength(8)
  })

  test('text-reply cards have only a fixed reply control below the footer, removed on completion', () => {
    const opts = {
      title: 'ops', text: 'type your reply', level: 'info' as const, notifyId: 'nf_reply', allowReply: true,
    }
    const card: any = buildNotifyCard(opts)
    expect(findButtonValues(card).map(button => button.text.content)).toEqual(['回复'])
    expect(cardBody(card).at(-1).columns[0].elements[0].behaviors[0].value.kind).toBe('notify_reply')
    const done = buildNotifyCard({ ...opts, resolution: {
      status: 'delivered', kind: 'text', text: '晚点', operatorOpenId: 'ou_owner',
    } })
    expect(findButtonValues(done)).toHaveLength(0)
    expect(JSON.stringify(done)).toContain('已回复')
  })

  test('renderer rejects mixed selection and text-reply cards', () => {
    expect(() => buildNotifyCard({
      title: 'ops', text: 'invalid', level: 'info', notifyId: 'nf_mixed', allowReply: true,
      buttons: [{ id: 'yes', text: '可以', type: 'default' }],
    })).toThrow('mutually exclusive')
  })

  test('buttons without notifyId are silently dropped (no dead value)', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'x', level: 'info',
      buttons: [{ id: 'a', text: 'A', type: 'default' }],
      // notifyId intentionally omitted
    })
    expect(card.config).toEqual({})
    expect(findButtonValues(card)).toHaveLength(0)
  })

  test('terminal resolution freezes choices while a definite callback rejection keeps buttons retryable', () => {
    const base = {
      title: 'ops', text: 'approve?', level: 'info' as const,
      notifyId: 'nf_abc',
      buttons: [{ id: 'approve', text: '✅ 通过', type: 'primary' as const }],
    }
    const states = [
      { status: 'processing' as const, want: /⏳/, color: 'blue', buttons: 0 },
      { status: 'delivered' as const, want: /反馈已送达/, color: 'green', buttons: 0 },
      { status: 'failed' as const, want: /回调失败:nope/, color: 'red', detail: 'nope', buttons: 1 },
      // unknown(ec149d7):外部回调已成功但本地确认状态未知 —— 红色冻结,无按钮。
      { status: 'unknown' as const, want: /确认状态未知，禁止自动重试/, color: 'red', detail: 'disk gone', buttons: 0 },
      { status: 'done' as const, want: /已选择/, color: 'green', buttons: 0 },
    ]
    for (const s of states) {
      const card: any = buildNotifyCard({
        ...base,
        resolution: {
          status: s.status, buttonId: 'approve', text: '✅ 通过',
          operatorOpenId: 'ou_x', ...(s.detail ? { detail: s.detail } : {}),
        },
      })
      expect(findButtonValues(card)).toHaveLength(s.buttons)
      const marker: any = cardBody(card).find(
        (e: any) => e.tag === 'markdown' && typeof e.content === 'string' && e.content.includes('已选'),
      )
      expect(marker).toBeTruthy()
      expect(marker.content).toMatch(s.want)
      expect(marker.content).toContain(s.color)
    }
  })

  test('delivered with caller reply renders the reply as its own line', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'approve?', level: 'info',
      notifyId: 'nf_abc',
      buttons: [{ id: 'ship', text: '🚢 发布', type: 'primary' }],
      resolution: {
        status: 'delivered', buttonId: 'ship', text: '🚢 发布',
        operatorOpenId: 'ou_x', reply: '已发布 **v1.2.3** · 提交 `abc123`',
      },
    })
    const md = cardBody(card).filter((e: any) => e.tag === 'markdown').map((e: any) => e.content)
    expect(md.some((c: string) => c.includes('反馈已送达'))).toBe(true)
    expect(md.some((c: string) => c === '已发布 **v1.2.3** · 提交 `abc123`')).toBe(true)
  })

  test('reply 里的外链图片被降级(防炸卡),<font> 彩色保留', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'approve?', level: 'info',
      resolution: {
        status: 'delivered', buttonId: 'ship', text: '🚢 发布',
        operatorOpenId: 'ou_x',
        reply: "<font color='green'>done</font> ![证据](https://x/proof.png)",
      },
    })
    const md = cardBody(card).filter((e: any) => e.tag === 'markdown').map((e: any) => e.content)
    const reply = md.find((c: string) => c.includes('done'))
    expect(reply).toBeTruthy()
    // 外链图片语法被降级成纯文本标记,url 保留;<font> 不被转义。
    expect(reply).not.toMatch(/!\[/)
    expect(reply).toContain('https://x/proof.png')
    expect(reply).toContain("<font color='green'>done</font>")
  })

  test('failed image upload surfaces inline in red, never dropped', () => {
    const card: any = buildNotifyCard({
      title: 't', text: 'x', level: 'info',
      images: [{ key: '', src: '/abs/missing.png' }],
    })
    const err = cardBody(card).find(
      (e: any) => e.tag === 'markdown' && e.content.includes('图片上传失败'),
    )
    expect(err).toBeTruthy()
    expect(err.content).toContain('red')
    expect(err.content).toContain('/abs/missing.png')
  })
})

describe('parseButtons', () => {
  test('absent / empty array ⇒ no buttons', () => {
    expect(parseButtons(undefined).buttons).toEqual([])
    expect(parseButtons(null).buttons).toEqual([])
    expect(parseButtons([]).buttons).toEqual([])
  })

  test('happy path with type normalization', () => {
    const r = parseButtons([
      { id: 'a', text: 'A' },                    // type defaults
      { id: 'b', text: 'B', type: 'PRIMARY' },   // case-insensitive
      { id: 'c', text: 'C', type: 'danger' },
    ])
    expect(r.error).toBeUndefined()
    expect(r.buttons).toEqual([
      { id: 'a', text: 'A', type: 'default' },
      { id: 'b', text: 'B', type: 'primary' },
      { id: 'c', text: 'C', type: 'danger' },
    ])
  })

  test('rejects bad id, empty text, dup id, too long text, non-array; no count cap', () => {
    expect(parseButtons('nope').error).toMatch(/array/)
    expect(parseButtons([{ id: 'bad id!', text: 'x' }]).error).toMatch(/invalid/)
    expect(parseButtons([{ id: 'ok', text: '   ' }]).error).toMatch(/missing text/)
    expect(parseButtons([{ id: 'a', text: 'A' }, { id: 'a', text: 'B' }]).error).toMatch(/duplicated/)
    expect(parseButtons([{ id: 'a', text: 'x'.repeat(65) }]).error).toMatch(/> 64/)
    // 8 buttons is fine now (was capped at 5).
    expect(parseButtons(Array.from({ length: 8 }, (_, i) => ({ id: `b${i}`, text: 'x' }))).error).toBeUndefined()
    expect(parseButtons([{ id: 'a', text: 'A', type: 'laser' }]).buttons?.[0].type).toBe('default')
  })

  test('open_url: accepts http(s) url; rejects bad scheme / invalid URL', () => {
    const ok = parseButtons([
      { id: 'gmgn', text: 'GMGN', url: 'https://gmgn.ai/sol/token/x' },
      { id: 'cb', text: 'OK' },
    ])
    expect(ok.error).toBeUndefined()
    expect(ok.buttons?.[0]).toEqual({
      id: 'gmgn', text: 'GMGN', type: 'default', url: 'https://gmgn.ai/sol/token/x',
    })
    expect(ok.buttons?.[1]).toEqual({ id: 'cb', text: 'OK', type: 'default' })
    expect(parseButtons([{ id: 'a', text: 'A', url: 'ftp://x' }]).error).toMatch(/http/)
    expect(parseButtons([{ id: 'a', text: 'A', url: 'not a url' }]).error).toMatch(/valid URL/)
  })
})

describe('buildNotifyCard open_url', () => {
  test('url buttons render open_url behaviors without update_multi', () => {
    const card: any = buildNotifyCard({
      title: 't',
      text: 'body',
      level: 'info',
      buttons: [{ id: 'gmgn', text: 'GMGN', type: 'default', url: 'https://gmgn.ai/x' }],
    })
    expect(card.config).toEqual({})
    const col = card.body.elements.find((e: any) => e.tag === 'column_set')
    expect(col).toBeTruthy()
    const btn = col.columns[0].elements[0]
    expect(btn.behaviors[0].type).toBe('open_url')
    expect(btn.behaviors[0].default_url).toBe('https://gmgn.ai/x')
  })

  test('mixed open_url + callback: callback uses notify_id; update_multi on', () => {
    const card: any = buildNotifyCard({
      title: 't',
      text: 'body',
      level: 'info',
      notifyId: 'nf_test',
      buttons: [
        { id: 'gmgn', text: 'GMGN', type: 'default', url: 'https://gmgn.ai/x' },
        { id: 'ack', text: 'ACK', type: 'primary' },
      ],
    })
    expect(card.config).toEqual({ update_multi: true })
    const btns = card.body.elements.find((e: any) => e.tag === 'column_set').columns[0].elements
    expect(btns[0].behaviors[0].type).toBe('open_url')
    expect(btns[1].behaviors[0].type).toBe('callback')
    expect(btns[1].behaviors[0].value.notify_id).toBe('nf_test')
  })
})

describe('parseCallbackUrl', () => {
  test('absent / empty ⇒ no url, no error', () => {
    expect(parseCallbackUrl(undefined)).toEqual({})
    expect(parseCallbackUrl('')).toEqual({})
  })

  test('loopback accepted', () => {
    for (const u of [
      'http://127.0.0.1:9999/hook',
      'http://localhost:9999/hook',
      'http://[::1]:9999/hook',
    ]) {
      expect(parseCallbackUrl(u)).toEqual({ url: u })
    }
  })

  test('non-loopback / https / garbage rejected with reason', () => {
    expect(parseCallbackUrl('http://10.0.0.5:9999/hook').error).toMatch(/loopback/)
    expect(parseCallbackUrl('http://example.com/h').error).toMatch(/loopback/)
    expect(parseCallbackUrl('https://127.0.0.1:9999/h').error).toMatch(/http/)
    expect(parseCallbackUrl('not a url').error).toMatch(/bad URL/)
  })
})

function fakeRes(): { res: any; body: () => string } {
  let body = ''
  const res = {
    statusCode: 0,
    headersSent: false,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value },
    end(chunk?: string) {
      if (chunk != null) body += String(chunk)
      this.headersSent = true
    },
  }
  return { res, body: () => body }
}

async function* jsonChunks(json: string): AsyncGenerator<Buffer> {
  yield Buffer.from(json)
}

describe('notify extraHandler', () => {
  test('extraHandler returning true skips /notify', async () => {
    let extraCalls = 0
    const { res, body } = fakeRes()
    const req = {
      method: 'POST',
      url: '/notify',
      headers: { host: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from('{"project":"x","text":"hi"}') },
    } as any
    await dispatchNotifyRequest({
      bind: '127.0.0.1',
      port: 0,
      extraHandler: async (_req, handlerRes) => {
        extraCalls++
        handlerRes.statusCode = 200
        handlerRes.setHeader('content-type', 'text/plain')
        handlerRes.end('agents-handled')
        return true
      },
    }, req, res)
    expect(extraCalls).toBe(1)
    expect(body()).toBe('agents-handled')
    expect(res.statusCode).toBe(200)
  })

  test('extraHandler returning false keeps original notify 400 for missing project', async () => {
    let extraCalls = 0
    const { res, body } = fakeRes()
    const req = {
      method: 'POST',
      url: '/notify',
      headers: { host: '127.0.0.1' },
      // 同 postReq:上游 handleNotifyRequest 会调 IncomingMessage 口径的 setEncoding。
      setEncoding() { return this },
      [Symbol.asyncIterator]: () => jsonChunks('{}'),
    } as any
    await dispatchNotifyRequest({
      bind: '127.0.0.1',
      port: 0,
      extraHandler: async () => {
        extraCalls++
        return false
      },
    }, req, res)
    expect(extraCalls).toBe(1)
    expect(res.statusCode).toBe(400)
    expect(body()).toMatch(/missing "project"/)
  })

  test('GET / help includes /agents/identities', async () => {
    const { res, body } = fakeRes()
    const req = {
      method: 'GET',
      url: '/',
      headers: { host: '127.0.0.1' },
    } as any
    await dispatchNotifyRequest({ bind: '127.0.0.1', port: 0 }, req, res)
    expect(res.statusCode).toBe(200)
    expect(body()).toContain('/agents/identities')
  })
})

describe('notify allow_reply 文本回复卡(上游 ae411a6)', () => {
  /** 注入 transport,绕开模块级 feishu 单例,让断言落在卡片/调用次数上。 */
  function transport(sent: any[]) {
    return {
      sanitizeSessionName: (name: string) => name,
      chatIdForSession: () => 'oc_reply',
      uploadImageKey: async () => '',
      sendCard: async (_chatId: string, card: any) => { sent.push(card); return 'om_reply_1' },
    }
  }
  function postReq(payload: unknown): any {
    const json = JSON.stringify(payload)
    return {
      method: 'POST',
      url: '/notify',
      headers: { host: '127.0.0.1' },
      // handleNotifyRequest 按 IncomingMessage 口径调 setEncoding(上游 notify.ts),
      // 纯对象假体重放需补 no-op;真实 Readable 天然具备。
      setEncoding() { return this },
      [Symbol.asyncIterator]: () => jsonChunks(json),
    }
  }

  test('allow_reply 卡片:footer 之后渲染固定「回复」按钮,interactive(update_multi)为真', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: '请回复', level: 'info', notifyId: 'nf_reply_1', allowReply: true,
    })
    expect(card.config).toEqual({ update_multi: true })
    const btns = findButtonValues(card)
    expect(btns).toHaveLength(1)
    expect(btns[0].text.content).toBe('回复')
    expect(btns[0].behaviors[0].value).toEqual({ kind: 'notify_reply', notify_id: 'nf_reply_1' })
    // 固定按钮在 footer(hr + via notify)之后
    const els = cardBody(card)
    expect(els.findIndex((e: any) => e.tag === 'column_set'))
      .toBeGreaterThan(els.findIndex((e: any) => e.tag === 'hr'))
    expect(els[els.length - 1].tag).toBe('column_set')
  })

  test('默认(不带 allow_reply)不渲染回复按钮,卡片保持一次性', () => {
    const card: any = buildNotifyCard({ title: 'ops', text: 'hi', level: 'info', notifyId: 'nf_plain' })
    expect(card.config).toEqual({})
    expect(findButtonValues(card)).toHaveLength(0)
  })

  test('buttons 与 allow_reply 混用 → buildNotifyCard 抛互斥错误', () => {
    expect(() => buildNotifyCard({
      title: 'ops', text: 'hi', level: 'info', notifyId: 'nf_mix', allowReply: true,
      buttons: [{ id: 'a', text: 'A', type: 'default' }],
    })).toThrow(/mutually exclusive/)
  })

  test('HTTP:allow_reply:true → 注册回填 allowReply 并产出带回复按钮的卡片', async () => {
    const sent: any[] = []
    const { res, body } = fakeRes()
    await handleNotifyRequest(postReq({ project: 'feishu', text: '请回复', allow_reply: true }), res, transport(sent) as any)
    expect(res.statusCode).toBe(200)
    const payload = JSON.parse(body())
    expect(payload.ok).toBe(true)
    expect(payload.notify_id).toBeTruthy()
    const reg = getNotifyCallback(payload.notify_id)!
    expect(reg.allowReply).toBe(true)
    expect(reg.chatId).toBe('oc_reply')
    const replyBtn = findButtonValues(sent[0])[0]
    expect(replyBtn.behaviors[0].value).toEqual({ kind: 'notify_reply', notify_id: payload.notify_id })
  })

  test('HTTP:混用 buttons + allow_reply → 400 且不产出卡片(未调用 sendCard)', async () => {
    const sent: any[] = []
    const { res, body } = fakeRes()
    await handleNotifyRequest(postReq({
      project: 'feishu', text: 'hi', allow_reply: true, buttons: [{ id: 'a', text: 'A' }],
    }), res, transport(sent) as any)
    expect(res.statusCode).toBe(400)
    expect(body()).toMatch(/mutually exclusive/)
    expect(sent).toHaveLength(0)
  })

  test('HTTP:allow_reply 非布尔 → 400', async () => {
    const sent: any[] = []
    const { res, body } = fakeRes()
    await handleNotifyRequest(postReq({ project: 'feishu', text: 'hi', allow_reply: 'yes' }), res, transport(sent) as any)
    expect(res.statusCode).toBe(400)
    expect(body()).toContain('must be a boolean')
    expect(sent).toHaveLength(0)
  })

  test('resolution.kind === "text" 的标记渲染为「已回复」,按钮态仍为「已选择:」', () => {
    const asText: any = buildNotifyCard({
      title: 'ops', text: 'body', level: 'info', notifyId: 'nf_text',
      resolution: { status: 'delivered', kind: 'text', text: '用户原话', operatorOpenId: 'ou_x' },
    })
    const textMarker = cardBody(asText).find(
      (e: any) => e.tag === 'markdown' && typeof e.content === 'string' && e.content.includes('已回复'),
    )
    expect(textMarker).toBeTruthy()
    expect(textMarker.content).not.toContain('已选择')

    const asButton: any = buildNotifyCard({
      title: 'ops', text: 'body', level: 'info', notifyId: 'nf_btn',
      buttons: [{ id: 'a', text: '✅ 通过', type: 'primary' }],
      resolution: { status: 'delivered', buttonId: 'a', text: '✅ 通过', operatorOpenId: 'ou_x' },
    })
    const buttonMarker = cardBody(asButton).find(
      (e: any) => e.tag === 'markdown' && typeof e.content === 'string' && e.content.includes('已选择'),
    )
    expect(buttonMarker.content).toContain('已选择:✅ 通过')
  })

  test('buildNotifyReplyCard:等待态标题 + 取消按钮;送达态渲染回复原文', () => {
    const reg: any = { notifyId: 'nf_reply_card', title: '构建完成' }
    const waiting: any = buildNotifyReplyCard(reg, {
      id: 'reply_1', openId: 'ou_user', promptMessageId: 'om_prompt',
      openedAt: 1_700_000_000_000, status: 'waiting',
    })
    expect(waiting.config).toEqual({ update_multi: true })
    expect(waiting.header.title.content).toBe('等待用户输入')
    const cancel = waiting.body.elements.find((e: any) => e.tag === 'button')
    expect(cancel.behaviors[0].value).toEqual({
      kind: 'notify_reply_cancel', notify_id: 'nf_reply_card', reply_id: 'reply_1',
    })

    const delivered: any = buildNotifyReplyCard({
      notifyId: 'nf_reply_card', title: '构建完成',
      callbackUrl: 'http://127.0.0.1:0/notify/callback', chatId: 'oc_reply_card', messageId: 'om_reply_card',
      project: 'ops', text: 'body', level: 'info', imageKeys: [], buttons: [], createdAt: 1_700_000_000_000,
    }, {
      id: 'reply_1', openId: 'ou_user', promptMessageId: 'om_prompt',
      openedAt: 1_700_000_000_000, status: 'sending',
      response: { text: '已重跑', message_id: 'om_user', prompt_message_id: 'om_prompt' },
    }, { status: 'delivered' })
    expect(delivered.header.title.content).toBe('回复已送达')
    expect(delivered.body.elements.some((e: any) => e.content === '已重跑')).toBe(true)
    expect(delivered.body.elements.some((e: any) => e.tag === 'button')).toBe(false)
  })
})
