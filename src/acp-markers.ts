/** bili（billion-context）代理的可见性标记折显示。
 *
 * bili 在 compress/decompress/search_context/acp_status 执行后，会把标记写进响应流：
 * `📦 [ACP] Compressed …`、`📊 [ACP] acp_status result: …`、`❌ [ACP] … FAILED`。
 * 这些标记由代理生成（不是模型发言），原样进卡片会把压缩回执里的告警
 * （`Excluded N message(s) carrying unrecoverable media …`）和 acp_status 的全量报告
 * 灌进群聊。这里只保留标记的可读头部 —— 压缩统计与 acp_status 的状态行 —— 明细留给
 * bili 日志和 acp_status 工具本身。只改展示，不动上下文。
 */

/** 标记行前缀：bili 用 emoji + `[ACP]` 开头（`buildVisibilityMarker`），行首可能带空格。 */
const MARKER_LINE = /^\s*(\S+)\s*\[ACP\]/u
/** 压缩回执尾部统计：`→ 3 block(s), ~51304 tokens saved.` */
const COMPRESS_STATS = /→\s*(\d+\s*block\(s\),\s*~[\d,]+\s*tokens saved\.)/
const STATUS_OPEN = '[acp-status]'
const STATUS_CLOSE = '[/acp-status]'
/** acp_status 标记体最多扫描的行数；找不到收尾标签时按单行标记处理，绝不吞掉后续正文。 */
const STATUS_BLOCK_MAX_LINES = 200
/** 其余标记（decompress/search_context/失败回执）保留的字符数。 */
const MARKER_HEAD_CHARS = 160
/** 压缩回执没有统计行时的字符上限。 */
const COMPRESS_HEAD_CHARS = 200

/** 按字符（不是 UTF-16 码元）截断，避免把 emoji 切成半个。 */
function truncate(text: string, limit: number): string {
  const chars = [...text]
  return chars.length > limit ? chars.slice(0, limit).join('') : text
}

function condenseStatusBlock(block: string): string {
  const open = block.indexOf(STATUS_OPEN)
  const close = block.lastIndexOf(STATUS_CLOSE)
  const resultAt = block.indexOf('result:')
  const body = open >= 0
    ? block.slice(open + STATUS_OPEN.length, close > open ? close : block.length)
    : resultAt >= 0 ? block.slice(resultAt + 'result:'.length) : ''
  const headline = body.split('\n').map(line => line.trim()).find(line => line.length > 0)
  return headline
    ? `📊 [ACP] acp_status result: ${truncate(headline, 120)} …`
    : '📊 [ACP] acp_status result …'
}

function condenseMarkerLine(line: string): string {
  const trimmed = line.trim()
  const icon = MARKER_LINE.exec(trimmed)?.[1] ?? '📦'
  const stats = COMPRESS_STATS.exec(trimmed)
  if (stats) return `${icon} [ACP] Compressed … → ${stats[1]}`
  const saved = trimmed.indexOf(' tokens saved.')
  if (saved >= 0) {
    return `${truncate(trimmed.slice(0, saved + ' tokens saved.'.length), COMPRESS_HEAD_CHARS)} …`
  }
  return trimmed.length > MARKER_HEAD_CHARS ? `${truncate(trimmed, MARKER_HEAD_CHARS)} …` : trimmed
}

/** 把 bili 的 ACP 可见性标记折成一行可读摘要；非标记文本原样返回。 */
export function condenseAcpMarkers(text: string): string {
  if (!text.includes('[ACP]')) return text
  const lines = text.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!MARKER_LINE.test(line)) {
      out.push(line)
      continue
    }
    if (line.includes('acp_status')) {
      let close = -1
      for (let j = i; j < lines.length && j - i < STATUS_BLOCK_MAX_LINES; j += 1) {
        if (lines[j]!.includes(STATUS_CLOSE)) {
          close = j
          break
        }
      }
      if (close >= 0) {
        out.push(condenseStatusBlock(lines.slice(i, close + 1).join('\n')))
        i = close
        continue
      }
      // 没有收尾标签时只折叠当前行，后续正文原样保留。
      out.push(condenseStatusBlock(line))
      continue
    }
    out.push(condenseMarkerLine(line))
  }
  return out.join('\n')
}
