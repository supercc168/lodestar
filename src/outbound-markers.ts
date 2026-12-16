import { realpathSync, statSync, type Stats } from 'node:fs'
import { CONFIG_FILE } from './paths'

/** 只锚定 askusr 前缀；payload 用括号平衡扫描，避免选项文本里的 `]`/`]]`
 *  或模型少写一个闭合 `]`、多写一个 `}` 时整段匹配失败。 */
const ASKUSR_OPEN_RE = /\[\[askusr:[ \t]*/g

const SEND_MARKER = '[[send:'

/** 定时冲刷不能截断标记。跨增量只记匹配到的前缀和可能的第一个右括号，不重复累计或扫描文件路径。 */
export function sendMarkerTail(text: string): string {
  const close = text.lastIndexOf(']]')
  const line = text.slice(Math.max(text.lastIndexOf('\n') + 1, close < 0 ? 0 : close + 2))
  if (line.includes(SEND_MARKER)) return line.endsWith(']') ? SEND_MARKER + ']' : SEND_MARKER
  for (let length = SEND_MARKER.length - 1; length > 0; length--) {
    const prefix = SEND_MARKER.slice(0, length)
    if (line.endsWith(prefix)) return prefix
  }
  return ''
}

export interface SendMarkerScan {
  paths: string[]
  nextOffset: number
}

/** Incrementally scans `text` from `startOffset` for complete single-line `[[send: …]]` markers,
 * matching `/\[\[send:([^\n]*?)\]\]/g` linearly. Returns newly completed marker paths and the safe
 * resume offset so streamed deltas trigger each complete marker once, immediately upon `]]`. */
export function scanSendMarkerPaths(text: string, startOffset = 0): SendMarkerScan {
  const offset = Math.max(0, Math.min(startOffset, text.length))
  const paths: string[] = []
  // Next `]]` and line break after the current marker; markers only move forward, so each of
  // these is searched past its last answer and the text is scanned once.
  let close = -2
  let lineEnd = -2
  let lastEnd = offset
  for (let start = text.indexOf(SEND_MARKER, offset); start >= 0;) {
    const body = start + SEND_MARKER.length
    if (close !== -1 && close < body) close = text.indexOf(']]', body)
    if (close === -1) break
    if (lineEnd < body) {
      lineEnd = text.indexOf('\n', body)
      if (lineEnd < 0) lineEnd = text.length
    }
    if (close > lineEnd) {
      start = text.indexOf(SEND_MARKER, start + 1)
      continue
    }
    const path = text.slice(body, close).trim()
    if (path) paths.push(path)
    lastEnd = close + 2
    start = text.indexOf(SEND_MARKER, lastEnd)
  }
  // Single-line markers never cross `\n`; any unclosed prefix before the last `\n` can never match.
  const lastLineStart = text.lastIndexOf('\n') + 1
  return { paths, nextOffset: Math.max(lastEnd, lastLineStart) }
}

/** Paths of `[[send: …]]` markers, matched exactly as `/\[\[send:([^\n]*?)\]\]/g` and trimmed. */
export function extractSendMarkerPaths(text: string): string[] {
  return scanSendMarkerPaths(text, 0).paths
}

export interface AskUsrMarker {
  raw: string
  payload: string
}

interface AskUsrMarkerSpan extends AskUsrMarker {
  start: number
  end: number
}

/** 从 `start`（必须是 `{`）扫描一个完整 JSON object，字符串感知。
 *  命中换行则失败（askusr 要求单行）。返回 object 结束后的下标，失败返回 -1。 */
function scanJsonObjectEnd(text: string, start: number): number {
  if (text[start] !== '{') return -1
  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\n' || ch === '\r') return -1
    if (inString) {
      if (escape) {
        escape = false
        continue
      }
      if (ch === '\\') {
        escape = true
        continue
      }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      depth++
      continue
    }
    if (ch === '}') {
      depth--
      if (depth === 0) return i + 1
      if (depth < 0) return -1
    }
  }
  return -1
}

function skipSpaces(text: string, start: number): number {
  let i = start
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
  return i
}

/** 模型常在 root object 后再多写一个 `}`（如 `...}}]`）。合法 JSON 已在
 *  `jsonEnd` 闭合，这里只吞掉其后多余的 `}`，payload 仍取平衡扫描结果。 */
function skipExtraRootClosers(text: string, start: number): number {
  let i = skipSpaces(text, start)
  while (i < text.length && text[i] === '}') {
    i = skipSpaces(text, i + 1)
  }
  return i
}

function extractAskUsrMarkerSpans(text: string): AskUsrMarkerSpan[] {
  const markers: AskUsrMarkerSpan[] = []
  ASKUSR_OPEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ASKUSR_OPEN_RE.exec(text)) !== null) {
    const openStart = match.index
    let i = openStart + match[0].length
    i = skipSpaces(text, i)
    if (text[i] !== '{') {
      // 让下一次搜索从当前前缀之后继续，避免零宽死循环
      ASKUSR_OPEN_RE.lastIndex = openStart + 2
      continue
    }
    const jsonEnd = scanJsonObjectEnd(text, i)
    if (jsonEnd < 0) {
      ASKUSR_OPEN_RE.lastIndex = openStart + 2
      continue
    }
    // 规范是 `]]`；模型偶尔少写一个 `]`，或 root 后再多一个 `}`。
    // 至少吃掉一个 `]` 才认定完整，避免 JSON 刚闭合、`]` 还在后续 delta 时过早触发。
    let j = skipExtraRootClosers(text, jsonEnd)
    let brackets = 0
    while (brackets < 2 && j < text.length && text[j] === ']') {
      j++
      brackets++
    }
    if (brackets < 1) {
      ASKUSR_OPEN_RE.lastIndex = openStart + 2
      continue
    }
    const payload = text.slice(i, jsonEnd).trim()
    if (!payload) {
      ASKUSR_OPEN_RE.lastIndex = j
      continue
    }
    markers.push({
      raw: text.slice(openStart, j),
      payload,
      start: openStart,
      end: j,
    })
    ASKUSR_OPEN_RE.lastIndex = j
  }
  return markers
}

export function extractAskUsrMarkers(text: string): AskUsrMarker[] {
  return extractAskUsrMarkerSpans(text).map(({ raw, payload }) => ({ raw, payload }))
}

export function stripAskUsrMarkers(text: string, replacement = ''): string {
  const markers = extractAskUsrMarkerSpans(text)
  if (markers.length === 0) return text
  let out = ''
  let last = 0
  for (const marker of markers) {
    out += text.slice(last, marker.start)
    out += replacement
    last = marker.end
  }
  out += text.slice(last)
  return out
}

const MSYS_DRIVE_PREFIX_RE = /^\/([a-zA-Z])\//

/** Normalize an outbound file path so the daemon can actually read it.
 * On Windows, MSYS / Git Bash emit drive paths as `/c/Users/...`
 * (= `C:\Users\...`); Node's fs treats a leading `/` as "root of the
 * current drive" and stats `C:\c\Users\...` instead, so the upload
 * fails with ENOENT. Rewrite the MSYS drive prefix to a native
 * `C:\...` path. No-op on non-Windows (where `/c/...` is a legit
 * absolute path) and on anything that doesn't match the single-letter
 * drive prefix (`/home`, `/tmp`, `C:\...`, `C:/...`). `platform` is a
 * parameter so the Windows branch can be exercised from Linux tests. */
export function normalizeOutboundPath(p: string, platform: string = process.platform): string {
  if (platform !== 'win32') return p
  const m = MSYS_DRIVE_PREFIX_RE.exec(p)
  if (!m) return p
  return `${m[1].toUpperCase()}:\\` + p.slice(m[0].length).replace(/\//g, '\\')
}

/** `[[send:]]` 的目标是不是 Lodestar 配置文件（`CONFIG_FILE`，含 `LODESTAR_CONFIG` 指定的文件；内有飞书应用密钥与中转站 Key）。
 * 按目标文件比较：软链接按指向的文件，同一文件的硬链接或大小写不同的写法也算。只防误发，不是安全边界——Agent 有 shell，
 * 本就能读取并打印配置。配置文件或目标读不到时不算。 */
export function isLodestarConfigFile(path: string, configFile: string = CONFIG_FILE): boolean {
  let config: Stats
  let target: Stats
  try {
    config = statSync(configFile)
    target = statSync(path)
  } catch { return false }
  // 文件系统不提供 inode（报 0）时只比较 realpath。
  if (config.ino !== 0 && target.ino === config.ino && target.dev === config.dev) return true
  try { return realpathSync(path) === realpathSync(configFile) } catch { return false }
}
