import { describe, expect, test } from 'bun:test'
import { condenseAcpMarkers } from './acp-markers'

describe('condenseAcpMarkers', () => {
  test('compresses a compression receipt to its block/token statistics', () => {
    const receipt = '📦 [ACP] Compressed m03299–m03359, m03360–m03403, m03404–m03445 → 3 block(s), '
      + '~51304 tokens saved. Excluded 7 message(s) carrying unrecoverable media (no stored bytes and no '
      + 're-access handle in the message) from compression range — folding would destroy them permanently '
      + '(billion-context#1188/#2609). Ref-based media (remote URL / file id) folds normally since #5620 '
      + 'with its handle recorded in the summary; inline images fold normally too and stay restorable via '
      + 'decompress({ imageRef }).'
    expect(condenseAcpMarkers(receipt)).toBe('📦 [ACP] Compressed … → 3 block(s), ~51304 tokens saved.')
  })

  test('folds a multi-line acp_status report to its status headline and keeps following prose', () => {
    const text = [
      '📊 [ACP] acp_status result:',
      '[acp-status]',
      'UNCOMPRESSED — 133.8K | 300 visible messages + 122 unrefed',
      'Sorted by time',
      '',
      'm00138–m00437 (300 msgs, 131.1K (437/msg)) exec',
      '[/acp-status]',
      '',
      '压缩还没触发，因为还没到阈值。',
    ].join('\n')
    expect(condenseAcpMarkers(text)).toBe(
      '📊 [ACP] acp_status result: UNCOMPRESSED — 133.8K | 300 visible messages + 122 unrefed …\n\n压缩还没触发，因为还没到阈值。',
    )
  })

  test('leaves ordinary text and unrelated package emojis untouched', () => {
    const text = '📦 普通示意，不是 bili 标记。\n压缩已完成。'
    expect(condenseAcpMarkers(text)).toBe(text)
  })

  test('truncates a long failure marker without swallowing the next line', () => {
    const failure = `❌ [ACP] compress FAILED: ${'x'.repeat(300)}`
    const text = `${failure}\n下一行正文`
    const [first, second] = condenseAcpMarkers(text).split('\n')
    expect(first!.startsWith('❌ [ACP] compress FAILED: xxx')).toBe(true)
    expect(first!.endsWith(' …')).toBe(true)
    expect([...first!].length).toBeLessThan(200)
    expect(second).toBe('下一行正文')
  })

  test('an acp_status marker without a closing tag keeps later lines visible', () => {
    const text = '📊 [ACP] acp_status result: [acp-status] FROZEN — digest drift\n后面还有正文'
    expect(condenseAcpMarkers(text)).toBe('📊 [ACP] acp_status result: FROZEN — digest drift …\n后面还有正文')
  })

  test('returns the input untouched when no marker is present', () => {
    const text = '纯文本回复，没有标记。'
    expect(condenseAcpMarkers(text)).toBe(text)
  })
})
