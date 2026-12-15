import { open, stat } from 'node:fs/promises'
import type { ContextCompactedNotification } from './codex-process'
import { logDiagnostic, logError } from './log'

const ROLLOUT_SCAN_CHUNK_BYTES = 1024 * 1024
const ROLLOUT_LINE_HEAD_BYTES = 256
// Codex serializes top-level JSONL fields in struct order (`timestamp`, `ordinal`, `type`, `payload`),
// so `"type"` sits well within the first 256 bytes and `[^{}]*` never crosses into nested `payload` objects.
const ROLLOUT_RECORD_TYPE_HEAD_RE = /^\s*\{[^{}]*"type"\s*:\s*"(response_item|compacted)"/

/**
 * Incrementally tracks the raw JSONL byte size of active Codex model history
 * since the last native `compacted` record, using fixed-size chunk reads and
 * O(1) memory.
 *
 * Why chunked byte scanning instead of `readFile` / `Buffer.toString`:
 * A single session with many inline screenshots can reach 500+ MiB, which
 * exceeds V8's max string length (`0x1fffffe8`). Scanning raw bytes for `\n`
 * and decoding only the first 256 bytes of each line stays safe at any file
 * size and avoids JSON-parsing megabyte base64 payloads.
 */
export class CodexRolloutSizeTracker {
  private readonly chunkBytes: number
  private filePath: string | null = null
  private offset = 0
  private activeBytes = 0
  private pendingLineBytes = 0
  private pendingHeadBytes = Buffer.allocUnsafe(ROLLOUT_LINE_HEAD_BYTES)
  private pendingHeadLen = 0
  private inflight: Promise<number | null> | null = null

  constructor(chunkBytes = ROLLOUT_SCAN_CHUNK_BYTES) {
    this.chunkBytes = Math.max(64, chunkBytes)
  }

  reset(filePath: string | null = null): void {
    this.filePath = filePath
    this.offset = 0
    this.activeBytes = 0
    this.pendingLineBytes = 0
    this.pendingHeadLen = 0
  }

  measure(filePath: string): Promise<number | null> {
    if (this.inflight) {
      return this.inflight.then(() => this.measure(filePath))
    }
    const run = this.measureInternal(filePath).finally(() => {
      if (this.inflight === run) this.inflight = null
    })
    this.inflight = run
    return run
  }

  private async measureInternal(filePath: string): Promise<number | null> {
    if (this.filePath !== filePath) {
      this.reset(filePath)
    }
    let size: number
    try {
      size = (await stat(filePath)).size
    } catch (e: any) {
      if (e?.code !== 'ENOENT') {
        logError('codex-compaction: rollout size stat failed', e)
      }
      return null
    }
    if (size < this.offset) {
      // File truncated or replaced underneath us: rescan from the start.
      this.reset(filePath)
    }
    if (size === this.offset) {
      return this.activeBytes
    }
    let fh: Awaited<ReturnType<typeof open>> | null = null
    try {
      fh = await open(filePath, 'r')
      const buf = Buffer.allocUnsafe(Math.min(this.chunkBytes, size - this.offset))
      while (this.offset < size) {
        const toRead = Math.min(buf.length, size - this.offset)
        const { bytesRead } = await fh.read(buf, 0, toRead, this.offset)
        if (bytesRead <= 0) break
        this.consumeChunk(buf.subarray(0, bytesRead))
        this.offset += bytesRead
      }
      return this.activeBytes
    } catch (e: any) {
      this.reset(null)
      if (e?.code !== 'ENOENT') {
        logError('codex-compaction: rollout size read failed', e)
      }
      return null
    } finally {
      await fh?.close().catch(() => {})
    }
  }

  private consumeChunk(chunk: Buffer): void {
    let pos = 0
    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos)
      const end = nl === -1 ? chunk.length : nl + 1
      const segLen = end - pos
      if (this.pendingHeadLen < ROLLOUT_LINE_HEAD_BYTES) {
        const copyLen = Math.min(segLen, ROLLOUT_LINE_HEAD_BYTES - this.pendingHeadLen)
        chunk.copy(this.pendingHeadBytes, this.pendingHeadLen, pos, pos + copyLen)
        this.pendingHeadLen += copyLen
      }
      this.pendingLineBytes += segLen
      if (nl !== -1) {
        const head = this.pendingHeadBytes.subarray(0, this.pendingHeadLen).toString('utf8')
        const match = ROLLOUT_RECORD_TYPE_HEAD_RE.exec(head)
        if (match) {
          if (match[1] === 'compacted') {
            // `compacted` embeds `replacement_history`, which becomes the new request baseline.
            this.activeBytes = this.pendingLineBytes
          } else {
            this.activeBytes += this.pendingLineBytes
          }
        }
        this.pendingLineBytes = 0
        this.pendingHeadLen = 0
      }
      pos = end
    }
  }
}

const COMPACTION_METHODS = new Set([
  'thread/compacted',
  'context/compacted',
  'context_compacted',
  'contextCompacted',
])

const COMPACTION_TYPES = new Set([
  'compacted',
  'compaction',
  'compaction_trigger',
  'context_compacted',
  'context_compaction',
  'contextCompaction',
  'ContextCompaction',
])

function stringOrUndefined(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

function objectOrNull(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === 'object' ? v as Record<string, unknown> : null
}

/** Only fixed protocol diagnoses enter ordinary logs; payloads can contain
 * user text, tool output, source paths and conversation identifiers. */
export function logUnhandledAppServerEvent(reason: string): void {
  switch (reason) {
    case 'RAW_MESSAGE':
      logDiagnostic('codex-process: unsupported protocol message')
      return
    case 'NOTIFICATION':
      logDiagnostic('codex-process: unsupported protocol notification')
      return
    case 'ITEM_STARTED_UNMAPPED':
    case 'ITEM_COMPLETED_UNMAPPED':
      logDiagnostic('codex-process: unsupported protocol item')
      return
    case 'SERVER_REQUEST_UNSUPPORTED':
    case 'APPROVAL_RESPONSE_UNSUPPORTED':
      logDiagnostic('codex-process: unsupported control request')
      return
    default:
      logDiagnostic('codex-process: malformed protocol event')
  }
}

function compactionTypeOf(v: unknown): string | null {
  if (typeof v !== 'string') return null
  return COMPACTION_TYPES.has(v) ? v : null
}

function compactionPhase(sourceType: string | null, method: string): 'start' | 'end' | 'event' {
  if (method === 'item/started') return 'start'
  if (method === 'item/completed' || method === 'rawResponseItem/completed') return 'end'
  if (sourceType === 'compacted') return 'start'
  if (sourceType === 'context_compacted' || COMPACTION_METHODS.has(method)) return 'end'
  return 'event'
}

/** Codex exposes context compaction through more than one surface:
 * `thread/compacted` notifications in the app-server protocol, raw response
 * items in newer builds, and `event_msg {type:"context_compacted"}` in the
 * persisted rollout stream. Match only structured type/method fields; never
 * scan free-form text, because prompts and instructions may legitimately
 * mention compaction without an event having occurred. */
export function contextCompactionNoticeFromNotification(
  method: string,
  params: unknown,
): ContextCompactedNotification | null {
  return contextCompactionNoticeFromObject(method, objectOrNull(params) ?? {})
}

export function contextCompactionNoticeFromMessage(msg: unknown): ContextCompactedNotification | null {
  const root = objectOrNull(msg)
  if (!root) return null
  const method = stringOrUndefined(root.method) ?? stringOrUndefined(root.type) ?? 'raw_message'
  return contextCompactionNoticeFromObject(method, root)
}

function contextCompactionNoticeFromObject(
  method: string,
  root: Record<string, unknown>,
): ContextCompactedNotification | null {
  const payload = objectOrNull(root.payload)
  const candidates = [
    root,
    objectOrNull(root.event),
    payload,
    objectOrNull(root.item),
    objectOrNull(root.responseItem),
    objectOrNull(root.rawItem),
  ].filter((v): v is Record<string, unknown> => v != null)

  let sourceType: string | null = null
  for (const candidate of candidates) {
    sourceType = compactionTypeOf(candidate.type)
    if (sourceType) break
  }

  if (!COMPACTION_METHODS.has(method) && !sourceType) return null

  const rootItem = objectOrNull(root.item) ?? objectOrNull(root.responseItem) ?? objectOrNull(root.rawItem)
  const data = sourceType === 'compacted' && payload
    ? payload
    : rootItem && compactionTypeOf(rootItem.type)
      ? rootItem
      : root
  const item = objectOrNull(data.item) ?? objectOrNull(data.responseItem) ?? objectOrNull(data.rawItem) ?? rootItem ?? {}
  return {
    ...data,
    threadId:
      stringOrUndefined(data.threadId) ??
      stringOrUndefined(data.thread_id) ??
      stringOrUndefined(root.threadId) ??
      stringOrUndefined(root.thread_id),
    turnId:
      stringOrUndefined(data.turnId) ??
      stringOrUndefined(data.turn_id) ??
      stringOrUndefined(root.turnId) ??
      stringOrUndefined(root.turn_id),
    itemId:
      stringOrUndefined(data.itemId) ??
      stringOrUndefined(data.item_id) ??
      stringOrUndefined(item.id) ??
      stringOrUndefined(item.itemId) ??
      stringOrUndefined(item.item_id),
    timestamp: stringOrUndefined(root.timestamp) ?? stringOrUndefined(data.timestamp),
    recordType: stringOrUndefined(root.type),
    phase: compactionPhase(sourceType, method),
    sourceMethod: method,
    sourceType: sourceType ?? method,
  }
}
