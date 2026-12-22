import { localFetch } from './network'
/**
 * Persistent registration store for `/notify` cards that carry
 * interactive buttons.
 *
 * A caller POSTs `/notify` with `buttons:[{id,text,type?}]` and a
 * loopback `callback` URL. The notify server:
 *   1. generates a `notify_id`,
 *   2. renders each button with `value={kind:'notify_callback',notify_id,button_id}`,
 *   3. sends the card, and
 *   4. {@link register}s the binding here (notify_id → callback URL +
 *      original card params).
 *
 * When a user taps a button, the WS `card.action.trigger` event routes
 * to `kind:'notify_callback'` in `daemon.ts`, which looks the binding up
 * here and {@link dispatchCallback}s the click as a local-HTTP POST to
 * the caller's URL — closing the loop entirely on the host (no inbound
 * network). The caller's server acks 2xx; the daemon then
 * {@link markResolved}s and rebuilds the card into a resolved state.
 *
 * The map is persisted to {@link NOTIFY_CALLBACKS_FILE} so a daemon
 * restart does not strand clickable cards, and pruned to 7 days so the
 * file cannot grow unbounded. All communication is loopback-only — the
 * `/notify` HTTP server and the callback POST both stay on the host —
 * matching the owner-equivalent trust tier of the rest of the daemon
 * (same tier as `debug.sock` and the bot's stdin).
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { redactFeishuDiagnostic } from './agent-visible-text'
import { redactMemberIds } from './feishu-errors'
import { log, logError } from './log'
import { NOTIFY_CALLBACKS_FILE } from './paths'
import { writeJsonStateAtomic } from './state-store'

/** Caller-declared button shape (after validation). `type` mirrors the
 * Feishu schema-2.0 button `type` field; omitted serializes as the
 * client default (`default`). */
export interface NotifyButton {
  id: string
  text: string
  type: 'default' | 'primary' | 'danger'
  /** Optional open_url target; callback registration usually omits these. */
  url?: string
}

/** A registered interactive `/notify` card. Persisted wholesale so the
 * resolved-card rebuild after a click can re-render the original
 * images/text/header without re-uploading. */
export interface NotifyTextResponse {
  text: string
  /** User's message, distinct from the original notification message_id. */
  message_id: string
  prompt_message_id: string
}

export interface NotifyReplyState {
  id: string
  /** In-memory only; never written to disk. */
  openId?: string
  promptMessageId: string
  openedAt: number
  /** Version of the notification view that opened this prompt. New-mode
   * replies must still match this version when the text arrives. */
  version?: number
  status: 'waiting' | 'sending' | 'failed' | 'cancelled'
  cancelReason?: 'switched' | 'restart'
  response?: NotifyTextResponse
  error?: string
}

export type NotifyTransportState = 'pending' | 'applied' | 'unknown'

/** Normalized complete card input retained for idempotent PUT retries. Image
 * paths are caller data; uploaded keys remain in imageKeys. */
export interface NotifyDesiredBody {
  project: string
  title: string
  text: string
  level: 'info' | 'warn' | 'error'
  images: string[]
  buttons: NotifyButton[]
  allowReply: boolean
  callbackUrl: string
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export function canonicalNotifyHash(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

export function canonicalNotifyRequestHash(version: number, desired: NotifyDesiredBody): string {
  return canonicalNotifyHash({ version, desired })
}

/** A registered interactive `/notify` card. Persisted without any person
 * identity so the resolved-card rebuild after a click can re-render the
 * original images/text/header without re-uploading. */
export interface NotifyRegistration {
  notifyId: string
  /** Loopback HTTP URL the caller pledged to listen on. */
  callbackUrl: string
  chatId: string
  /** The original card's `message_id` — surfaced back to the caller in
   * the click payload so it can correlate / update. */
  messageId: string
  project: string
  title: string
  text: string
  level: 'info' | 'warn' | 'error'
  /** Uploaded image keys (already on Feishu's CDN — reuse, don't
   * re-upload, on the resolved rebuild). `key==''` marks an upload
   * failure rendered inline in red. */
  imageKeys: Array<{ key: string; src: string; error?: string }>
  buttons: NotifyButton[]
  allowReply?: boolean
  replyState?: NotifyReplyState
  /** Keep dedupe across explicit failed-attempt retries and different owners. */
  replyMessageIds?: string[]
  /** Written before a button callback can run. An interrupted dispatch must
   * not become retryable after restart because its external effect is unknown. */
  dispatchState?: { buttonId: string; startedAt: number }
  /** Unix-ms epoch. Used by {@link prune} (7-day TTL) and never
   * mutated after creation. */
  createdAt: number
  /** Set by {@link markResolved} on the first successful callback.
   * Further clicks return an idempotent "已处理过" toast and do NOT
   * re-dispatch — prevents a double-fire when two members tap the
   * same card near-simultaneously. */
  resolvedAt?: number
  resolvedBy?: { buttonId?: string }
  /** Dispatch was interrupted or its durable completion could not be
   * confirmed. Never retry automatically: the external side effect may
   * already have happened. */
  unknownAt?: number
  unknownBy?: { buttonId?: string }
  unknownReason?: string
  /** New durable creation/update lifecycle. Absent on legacy callers. */
  requestId?: string
  requestHash?: string
  requestVersion?: number
  requestBody?: NotifyDesiredBody
  feishuUuid?: string
  transportState?: NotifyTransportState
  transportDetail?: string
  desiredVersion?: number
  appliedVersion?: number
  desiredHash?: string
  appliedHash?: string
  appliedBody?: NotifyDesiredBody
  desiredBody?: NotifyDesiredBody
  /** First Feishu create attempt. The one-hour UUID dedupe window starts
   * here, not when the local request record was prepared. */
  createAttemptedAt?: number
  /** Persisted immediately before message.patch. Presence after restart means
   * the remote update outcome is ambiguous and must freeze as unknown. */
  updateDispatch?: { version: number; startedAt: number }
  updatedAt?: number
  /** Set once boot recovery has re-rendered an interrupted dispatch as UNKNOWN.
   * Absent on older records, which are therefore recovered one more time. */
  unknownRecoveredAt?: number
  /** Set once a boot has re-rendered a reply prompt whose person was not
   * persisted. Absent on older records, which are therefore presented once. */
  restartRecoveredAt?: number
}

/** Drop registrations older than this on load. 7 days matches the
 * daemon log retention; a card still clickable after a week is stale
 * UX, not a live handle. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Hard cap on the callback POST. Loopback round-trips are sub-100ms;
 * anything slower means the caller's server is wedged, and we must stay
 * inside Feishu's ~3s inline card-replace window so the resolved card
 * still renders. Surfaced as a timeout, not papered over. */
const CALLBACK_TIMEOUT_MS = 2500
export const NOTIFY_CREATE_RETRY_WINDOW_MS = 60 * 60 * 1000

const map = new Map<string, NotifyRegistration>()
let lastRuntimePruneAt = Date.now()
const RUNTIME_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Fast in-memory double-click guard. dispatchState separately preserves
 * uncertainty across a process interruption. */
const dispatching = new Set<string>()
export function isDispatching(notifyId: string): boolean { return dispatching.has(notifyId) }
export function setDispatching(notifyId: string): void { dispatching.add(notifyId) }
export function clearDispatching(notifyId: string): void { dispatching.delete(notifyId) }

/** HTTP create/update and Feishu answer paths share this keyed serializer.
 * The key is request_id before a notify_id exists, then notify_id afterward. */
const notifyLocks = new Map<string, Promise<void>>()
export async function withNotifyLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = notifyLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => current)
  notifyLocks.set(key, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (notifyLocks.get(key) === tail) notifyLocks.delete(key)
  }
}

/** Persistence target. Defaults to {@link NOTIFY_CALLBACKS_FILE}; the
 * `__setStoreFileForTest` escape hatch redirects it so the unit test
 * can run hermetically without clobbering the user's real state. */
let storeFile = NOTIFY_CALLBACKS_FILE

/** Serialize a copy without any person identity. The live map keeps the raw
 * id only while the prompt is active; it is never written to disk. */
function persistableRegistration(reg: NotifyRegistration): NotifyRegistration {
  const copy = JSON.parse(JSON.stringify(reg)) as NotifyRegistration
  for (const holder of [copy.replyState, (copy as any).dispatchState, (copy as any).resolvedBy, (copy as any).unknownBy]) {
    if (!holder) continue
    delete holder.openId
    delete holder.openIdHash
  }
  return copy
}

function saveCallbacks(): void {
  try {
    const obj: Record<string, NotifyRegistration> = {}
    for (const [k, v] of map) obj[k] = persistableRegistration(v)
    writeJsonStateAtomic(storeFile, obj)
  } catch (e) {
    logError('notify.callbacks.save_failed', e)
    throw e
  }
}

const STORED_BUTTON_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function validStoredButton(value: unknown): value is NotifyButton {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const button = value as Record<string, unknown>
  if (typeof button.id !== 'string' || !STORED_BUTTON_ID_RE.test(button.id)
    || typeof button.text !== 'string' || !button.text.trim() || button.text.length > 64
    || !['default', 'primary', 'danger'].includes(String(button.type))) return false
  if (button.url !== undefined) {
    if (typeof button.url !== 'string' || button.url.length > 2000) return false
    try {
      const url = new URL(button.url)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    } catch { return false }
  }
  return Object.keys(button).every(key => ['id', 'text', 'type', 'url'].includes(key))
}

function validStoredCallbackUrl(value: string): boolean {
  if (!value) return true
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/^\[|]$/g, '')
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(host)
  } catch { return false }
}

function validDesiredBody(value: unknown): value is NotifyDesiredBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const desired = value as Record<string, unknown>
  if (!Object.keys(desired).every(key => [
    'project', 'title', 'text', 'level', 'images', 'buttons', 'allowReply', 'callbackUrl',
  ].includes(key))) return false
  if (typeof desired.project !== 'string' || !desired.project
    || typeof desired.title !== 'string' || typeof desired.text !== 'string' || !desired.text
    || !['info', 'warn', 'error'].includes(String(desired.level))
    || !Array.isArray(desired.images) || desired.images.some(image => typeof image !== 'string' || !image)
    || !Array.isArray(desired.buttons) || desired.buttons.some(button => !validStoredButton(button))
    || typeof desired.allowReply !== 'boolean' || typeof desired.callbackUrl !== 'string'
    || !validStoredCallbackUrl(desired.callbackUrl)) return false
  const ids = new Set((desired.buttons as NotifyButton[]).map(button => button.id))
  if (ids.size !== desired.buttons.length || (desired.allowReply && desired.buttons.length > 0)) return false
  return true
}

function validImageKeys(value: unknown, desired: NotifyDesiredBody): boolean {
  if (!Array.isArray(value) || value.length !== desired.images.length) return false
  return value.every((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const image = entry as Record<string, unknown>
    return typeof image.key === 'string' && image.src === desired.images[index]
      && (image.error === undefined || typeof image.error === 'string')
      && Object.keys(image).every(key => ['key', 'src', 'error'].includes(key))
  })
}

function validReplyState(value: unknown): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const state = value as Record<string, any>
  // openId 只在内存里有值,落盘后缺席(人员标识不写盘),因此这里按可选校验。
  if (typeof state.id !== 'string' || !state.id
    || (state.openId !== undefined && (typeof state.openId !== 'string' || !state.openId))
    || typeof state.promptMessageId !== 'string' || !Number.isFinite(state.openedAt)
    || !['waiting', 'sending', 'failed', 'cancelled'].includes(state.status)
    || (state.version !== undefined && (!Number.isSafeInteger(state.version) || state.version < 1))
    || (state.cancelReason !== undefined && !['switched', 'restart'].includes(state.cancelReason))
    || (state.error !== undefined && typeof state.error !== 'string')) return false
  if (state.response !== undefined) {
    const response = state.response
    if (!response || typeof response !== 'object' || Array.isArray(response)
      || typeof response.text !== 'string' || typeof response.message_id !== 'string' || !response.message_id
      || typeof response.prompt_message_id !== 'string' || !response.prompt_message_id
      || !Object.keys(response).every(key => ['text', 'message_id', 'prompt_message_id'].includes(key))) return false
  }
  return Object.keys(state).every(key => [
    'id', 'openId', 'promptMessageId', 'openedAt', 'version', 'status', 'cancelReason', 'response', 'error',
  ].includes(key))
}

function validateDurableRegistration(rec: Record<string, any>, storedId: string): void {
  if (typeof rec.requestId !== 'string' || !rec.requestId || [...rec.requestId].length > 200
    || typeof rec.requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(rec.requestHash)
    || !Number.isSafeInteger(rec.requestVersion) || rec.requestVersion < 1
    || !validDesiredBody(rec.requestBody)
    || typeof rec.feishuUuid !== 'string' || rec.feishuUuid.length < 1 || rec.feishuUuid.length > 50
    || !['pending', 'applied', 'unknown'].includes(rec.transportState)
    || !Number.isSafeInteger(rec.desiredVersion) || rec.desiredVersion < 1
    || !Number.isSafeInteger(rec.appliedVersion) || rec.appliedVersion < 0
    || rec.appliedVersion > rec.desiredVersion
    || typeof rec.desiredHash !== 'string' || !/^[a-f0-9]{64}$/.test(rec.desiredHash)
    || !validDesiredBody(rec.desiredBody)
    || (rec.createAttemptedAt !== undefined && (!Number.isFinite(rec.createAttemptedAt) || rec.createAttemptedAt < 0))
    || (rec.updateDispatch !== undefined && (!rec.updateDispatch || typeof rec.updateDispatch !== 'object'
      || !Number.isSafeInteger(rec.updateDispatch.version) || rec.updateDispatch.version < 1
      || !Number.isFinite(rec.updateDispatch.startedAt)))) {
    throw new Error(`notify request lifecycle invalid: ${storedId}`)
  }
  if (canonicalNotifyRequestHash(rec.requestVersion, rec.requestBody) !== rec.requestHash
    || canonicalNotifyHash(rec.desiredBody) !== rec.desiredHash) {
    throw new Error(`notify request hash mismatch: ${storedId}`)
  }
  if (rec.project !== rec.desiredBody.project || rec.title !== rec.desiredBody.title
    || rec.text !== rec.desiredBody.text || rec.level !== rec.desiredBody.level
    || rec.callbackUrl !== rec.desiredBody.callbackUrl || rec.allowReply !== rec.desiredBody.allowReply
    || canonicalNotifyHash(rec.buttons) !== canonicalNotifyHash(rec.desiredBody.buttons)
    || !validImageKeys(rec.imageKeys, rec.desiredBody)) {
    throw new Error(`notify desired representation mismatch: ${storedId}`)
  }
  if (!validReplyState(rec.replyState)
    || (rec.replyMessageIds !== undefined && (!Array.isArray(rec.replyMessageIds)
      || rec.replyMessageIds.some((id: unknown) => typeof id !== 'string' || !id)))
    || (rec.dispatchState !== undefined && (!rec.dispatchState || typeof rec.dispatchState !== 'object'
      || typeof rec.dispatchState.buttonId !== 'string'
      || (rec.dispatchState.openId !== undefined && typeof rec.dispatchState.openId !== 'string')
      || !Number.isFinite(rec.dispatchState.startedAt)))
    || (rec.resolvedAt !== undefined && (!Number.isFinite(rec.resolvedAt) || !rec.resolvedBy
      || (rec.resolvedBy.openId !== undefined && (typeof rec.resolvedBy.openId !== 'string' || !rec.resolvedBy.openId))
      || (rec.resolvedBy.buttonId !== undefined && typeof rec.resolvedBy.buttonId !== 'string')))
    || (rec.unknownAt !== undefined && (!Number.isFinite(rec.unknownAt)
      || (rec.unknownBy !== undefined && (typeof rec.unknownBy !== 'object'
        || (rec.unknownBy.openId !== undefined && typeof rec.unknownBy.openId !== 'string')
        || (rec.unknownBy.buttonId !== undefined && typeof rec.unknownBy.buttonId !== 'string')))
      || (rec.unknownReason !== undefined && typeof rec.unknownReason !== 'string')))) {
    throw new Error(`notify answer state invalid: ${storedId}`)
  }
  if (rec.appliedVersion === 0) {
    if (rec.appliedHash !== undefined || rec.appliedBody !== undefined) {
      throw new Error(`notify unapplied lifecycle invalid: ${storedId}`)
    }
  } else if (typeof rec.appliedHash !== 'string' || !/^[a-f0-9]{64}$/.test(rec.appliedHash)
    || !validDesiredBody(rec.appliedBody) || canonicalNotifyHash(rec.appliedBody) !== rec.appliedHash) {
    throw new Error(`notify applied hash mismatch: ${storedId}`)
  }
  if (rec.transportState === 'applied' && (!rec.messageId || rec.appliedVersion !== rec.desiredVersion
    || rec.appliedHash !== rec.desiredHash
    || canonicalNotifyHash(rec.appliedBody) !== canonicalNotifyHash(rec.desiredBody))) {
    throw new Error(`notify applied lifecycle invalid: ${storedId}`)
  }
}

/** Load + prune on daemon boot. Stale entries (older than 7 days) and
 * any shape-mismatched record are dropped so a corrupted/partial file
 * never wedges the store. An unreadable or corrupt store is an error,
 * since treating it as empty would lose callback deduplication records. */
export function loadCallbacks(): NotifyRegistration[] {
  const interruptedCallbacks: NotifyRegistration[] = []
  let raw: string
  try {
    raw = readFileSync(storeFile, 'utf8')
  } catch (error: any) {
    if (error?.code === 'ENOENT') return []
    logError('notify.callbacks.read_failed', error)
    throw error
  }
  try {
    const obj = JSON.parse(raw) as Record<string, any>
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('notify callback store must be an object')
    const cutoff = Date.now() - MAX_AGE_MS
    let dropped = 0
    let interrupted = 0
    let migrated = false
    const requestIds = new Set<string>()
    for (const [storedId, rec] of Object.entries(obj)) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error(`notify callback record invalid: ${storedId}`)
      if (typeof rec.notifyId !== 'string' || rec.notifyId !== storedId || typeof rec.callbackUrl !== 'string') {
        throw new Error(`notify callback identity invalid: ${storedId}`)
      }
      if (typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)) {
        throw new Error(`notify callback createdAt invalid: ${storedId}`)
      }
      if (typeof rec.chatId !== 'string' || typeof rec.messageId !== 'string'
        || typeof rec.project !== 'string' || typeof rec.title !== 'string' || typeof rec.text !== 'string'
        || !['info', 'warn', 'error'].includes(rec.level)
        || !Array.isArray(rec.imageKeys) || !Array.isArray(rec.buttons)
        || (rec.allowReply !== undefined && typeof rec.allowReply !== 'boolean')) {
        throw new Error(`notify callback body invalid: ${storedId}`)
      }
      // 旧版本把操作人标识写进了状态文件:读到即清理,之后不再回写。
      for (const holder of [rec.replyState, rec.dispatchState, rec.resolvedBy, rec.unknownBy]) {
        if (!holder || typeof holder !== 'object') continue
        if ('openId' in holder) { delete holder.openId; migrated = true }
        if ('openIdHash' in holder) { delete holder.openIdHash; migrated = true }
      }
      // 没有持久化操作人标识,等待中的回复提示无法恢复:取消并请用户重新点击。
      if (rec.replyState?.status === 'waiting' && !rec.resolvedAt && !rec.unknownAt) {
        rec.replyState.status = 'cancelled'
        rec.replyState.cancelReason = 'restart'
        interrupted++
      }
      if (rec.requestId !== undefined) {
        if (requestIds.has(rec.requestId)) {
          throw new Error(`notify request identity invalid: ${storedId}`)
        }
        requestIds.add(rec.requestId)
        validateDurableRegistration(rec, storedId)
        if (rec.updateDispatch && rec.transportState === 'pending') {
          rec.transportState = 'unknown'
          rec.transportDetail = 'service restarted while a Feishu card update was in flight'
          rec.unknownAt = Date.now()
          rec.unknownReason = rec.transportDetail
          interrupted++
        }
        if (!rec.messageId && rec.transportState === 'pending' && rec.createAttemptedAt !== undefined
          && Date.now() - rec.createAttemptedAt >= NOTIFY_CREATE_RETRY_WINDOW_MS) {
          rec.transportState = 'unknown'
          rec.transportDetail = 'notification creation exceeded Feishu UUID dedupe window'
          rec.unknownAt = Date.now()
          rec.unknownReason = rec.transportDetail
          interrupted++
        }
      } else if (rec.createdAt < cutoff) { dropped++; continue }
      // A durable sending marker precedes the external POST. After a crash
      // its outcome is uncertain; never replay a potentially delivered reply.
      if (rec.replyState?.status === 'sending' && !rec.resolvedAt && !rec.unknownAt) {
        rec.unknownAt = Date.now()
        rec.unknownBy = {}
        rec.unknownReason = '服务在文字回复回传期间中断，无法确认是否送达，禁止自动重试'
        interrupted++
      }
      if (rec.dispatchState && !rec.resolvedAt && !rec.unknownAt) {
        rec.unknownAt = Date.now()
        rec.unknownBy = { buttonId: rec.dispatchState.buttonId }
        rec.unknownReason = '服务在按钮回调期间中断，无法确认是否送达，禁止自动重试'
        interrupted++
      }
      map.set(rec.notifyId, rec as NotifyRegistration)
      if (rec.unknownAt && !rec.unknownRecoveredAt && !interruptedCallbacks.includes(rec)) {
        interruptedCallbacks.push(rec)
      }
      // A cancelled restart prompt whose expired card was not shown yet is
      // retried on the next boot; successful recovery records the marker.
      if (rec.replyState?.status === 'cancelled' && rec.replyState.cancelReason === 'restart'
        && !rec.restartRecoveredAt && !interruptedCallbacks.includes(rec)) {
        interruptedCallbacks.push(rec)
      }
    }
    if (interrupted) log('notify.callbacks.interrupted_state_unknown')
    if (dropped > 0 || interrupted > 0 || migrated) saveCallbacks()
  } catch (e) {
    logError('notify.callbacks.load_failed', e)
    throw e
  }
  return interruptedCallbacks
}

export function register(reg: NotifyRegistration): void {
  // The daemon is expected to run for weeks; prune-on-boot alone lets a
  // long-lived process grow this map and its state file without bound.
  const now = Date.now()
  if (now - lastRuntimePruneAt >= RUNTIME_PRUNE_INTERVAL_MS) {
    removeExpired(now)
    lastRuntimePruneAt = now
  }
  if (reg.requestId) {
    const existing = getByRequestId(reg.requestId)
    if (existing && existing.notifyId !== reg.notifyId) throw new Error(`notify request_id already exists: ${reg.requestId}`)
    if (map.has(reg.notifyId)) throw new Error(`notify_id already exists: ${reg.notifyId}`)
  }
  // The notification is already visible. Keep its live registration even
  // when this single save fails. Dispatch still requires a durable marker.
  map.set(reg.notifyId, reg)
  saveCallbacks()
}

export function get(notifyId: string): NotifyRegistration | undefined {
  return map.get(notifyId)
}

export function getByRequestId(requestId: string): NotifyRegistration | undefined {
  let found: NotifyRegistration | undefined
  for (const rec of map.values()) {
    if (rec.requestId !== requestId) continue
    if (found) throw new Error(`duplicate notify request_id: ${requestId}`)
    found = rec
  }
  return found
}

/** Persist a lifecycle mutation atomically with an in-memory rollback. */
export function mutateRegistration(notifyId: string, mutate: (rec: NotifyRegistration) => void): NotifyRegistration {
  const rec = map.get(notifyId)
  if (!rec) throw new Error(`notify registration not found: ${notifyId}`)
  const previous = structuredClone(rec)
  mutate(rec)
  try {
    saveCallbacks()
    return rec
  } catch (error) {
    for (const key of Object.keys(rec) as Array<keyof NotifyRegistration>) delete rec[key]
    Object.assign(rec, previous)
    throw error
  }
}

/** Validate the immutable card ownership and applied view before accepting an
 * answer. Legacy records retain their historical relaxed missing-context
 * behavior; new request_id records require every binding. */
export function validateNotifyInteraction(
  reg: NotifyRegistration,
  input: {
    version?: unknown
    chatId?: string
    messageId?: string
    expectedMessageId?: string
    project?: string
    openId?: string
  },
): string | null {
  const expectedMessageId = input.expectedMessageId ?? reg.messageId
  if (!input.openId) return '无法识别操作人，操作未执行'
  // Legacy cards were explicitly registration-routed so forwarded/copied
  // callbacks with missing or changed Feishu context remained usable.
  if (!reg.requestId) return null
  if (input.chatId && input.chatId !== reg.chatId) return '通知不属于当前群，操作未执行'
  if (input.messageId && input.messageId !== expectedMessageId) return '通知消息已过期或不匹配，操作未执行'
  if (!input.project || input.project !== reg.project) return '通知不属于当前项目，操作未执行'
  if (!input.chatId || input.chatId !== reg.chatId) return '通知缺少原群归属，操作未执行'
  if (!input.messageId || input.messageId !== expectedMessageId) return '通知缺少原消息归属，操作未执行'
  const version = typeof input.version === 'number' ? input.version : Number(input.version)
  if (!Number.isSafeInteger(version) || version !== reg.appliedVersion
    || reg.appliedVersion !== reg.desiredVersion || reg.transportState !== 'applied') {
    return '通知版本已过期或尚未送达，操作未执行'
  }
  return null
}

/** Some callbacks lack chat or message context. When Feishu supplies it, a
 * forwarded copy must never operate the original notification. Cancellation
 * belongs to the separate input card. An old cancel id is checked by cancel(). */
export function notifyActionRefusal(data: any): string | null {
  const value = data?.action?.value
  if (!['notify_callback', 'notify_reply', 'notify_reply_cancel'].includes(value?.kind)) return null
  const reg = get(value.notify_id)
  if (!reg) return '通知已过期或已移除'
  const chatId = data?.context?.open_chat_id
  const messageId = data?.context?.open_message_id
  const expected = value.kind === 'notify_reply_cancel' ? reg.replyState?.promptMessageId : reg.messageId
  return (chatId && chatId !== reg.chatId) || (messageId && expected && messageId !== expected)
    ? '请在原通知所在的会话和卡片上操作' : null
}

/** Commit the uncertain interval before any external side effect is allowed. */
export function beginCallbackDispatch(notifyId: string, buttonId: string, _openId: string): void {
  const rec = map.get(notifyId)
  if (!rec) throw new Error(`notify registration not found: ${notifyId}`)
  if (rec.resolvedAt || rec.unknownAt || rec.dispatchState) throw new Error('notify callback is already dispatched or finalized')
  rec.dispatchState = { buttonId, startedAt: Date.now() }
  try { saveCallbacks() }
  catch (error) { delete rec.dispatchState; throw error }
}

/** A failed POST becomes retryable only once removing its pending marker is
 * durable. Retain UNKNOWN when that transition cannot be saved. */
export function recordCallbackFailure(notifyId: string): { state: 'retry' } | { state: 'unknown'; detail: string } {
  const rec = map.get(notifyId)
  if (!rec?.dispatchState) throw new Error(`notify callback is not dispatching: ${notifyId}`)
  const state = rec.dispatchState
  delete rec.dispatchState
  try { saveCallbacks(); return { state: 'retry' } }
  catch (error) {
    rec.dispatchState = state
    const detail = `callback failure persistence failed: ${error instanceof Error ? error.message : error}`
    try { markUnknown(notifyId, state.buttonId, detail) }
    catch (unknownError) {
      rec.unknownReason = `${detail}; unknown tombstone persistence also failed: ${unknownError instanceof Error ? unknownError.message : unknownError}`
    }
    return { state: 'unknown', detail: rec.unknownReason ?? detail }
  }
}

export function pendingRepliesForChat(chatId: string): NotifyRegistration[] {
  return [...map.values()].filter(rec => rec.chatId === chatId && !rec.resolvedAt && !rec.unknownAt
    && (rec.replyState?.status === 'waiting' || rec.replyState?.status === 'sending'))
}

export function hasReplyMessage(chatId: string, messageId: string): boolean {
  return !!messageId && [...map.values()].some(rec => rec.chatId === chatId
    && (rec.replyMessageIds?.includes(messageId) || rec.replyState?.response?.message_id === messageId))
}

/** Mutate only after the state has been durably written; a failed write must
 * not leave an invisible input reservation or authorize an external POST. */
export function setReplyState(notifyId: string, state: NotifyReplyState): void {
  const rec = map.get(notifyId)
  if (!rec) throw new Error(`notify registration not found: ${notifyId}`)
  const previous = rec.replyState
  const previousIds = rec.replyMessageIds
  const previousRecovered = rec.restartRecoveredAt
  rec.replyState = state
  // A new prompt supersedes the one an earlier boot already showed as expired:
  // the next restart must present this prompt's expiry too.
  if (state.status === 'waiting') delete rec.restartRecoveredAt
  if (state.response && !rec.replyMessageIds?.includes(state.response.message_id)) {
    rec.replyMessageIds = [...(rec.replyMessageIds ?? []), state.response.message_id]
  }
  try { saveCallbacks() }
  catch (error) {
    if (previous) rec.replyState = previous
    else delete rec.replyState
    if (previousIds) rec.replyMessageIds = previousIds
    else delete rec.replyMessageIds
    if (previousRecovered !== undefined) rec.restartRecoveredAt = previousRecovered
    throw error
  }
}

export function markResolved(notifyId: string, buttonId: string | undefined, _openId: string): void {
  const rec = map.get(notifyId)
  if (!rec) throw new Error(`notify registration not found: ${notifyId}`)
  const previous = {
    resolvedAt: rec.resolvedAt,
    resolvedBy: rec.resolvedBy,
    unknownAt: rec.unknownAt,
    unknownBy: rec.unknownBy,
    unknownReason: rec.unknownReason,
    dispatchState: rec.dispatchState,
  }
  rec.resolvedAt = Date.now()
  rec.resolvedBy = { ...(buttonId !== undefined ? { buttonId } : {}) }
  delete rec.unknownAt
  delete rec.unknownBy
  delete rec.unknownReason
  delete rec.dispatchState
  try {
    saveCallbacks()
  } catch (e) {
    // 墓碑必须 durable:落盘失败时回滚内存态并上抛——不能让"看似已解决、
    // 重启后复活可重放"的假墓碑存在(上游 ec149d7)。
    if (previous.resolvedAt === undefined) delete rec.resolvedAt
    else rec.resolvedAt = previous.resolvedAt
    if (previous.resolvedBy === undefined) delete rec.resolvedBy
    else rec.resolvedBy = previous.resolvedBy
    if (previous.unknownAt === undefined) delete rec.unknownAt
    else rec.unknownAt = previous.unknownAt
    if (previous.unknownBy === undefined) delete rec.unknownBy
    else rec.unknownBy = previous.unknownBy
    if (previous.unknownReason === undefined) delete rec.unknownReason
    else rec.unknownReason = previous.unknownReason
    if (previous.dispatchState !== undefined) rec.dispatchState = previous.dispatchState
    throw e
  }
}

/** Boot recovery presented this interruption; later boots must not repeat it. */
export function markUnknownRecovered(notifyId: string): void {
  const rec = map.get(notifyId)
  if (!rec) throw new Error(`notify registration not found: ${notifyId}`)
  rec.unknownRecoveredAt = Date.now()
  try { saveCallbacks() }
  catch (error) { delete rec.unknownRecoveredAt; throw error }
}

/** Boot recovery presented a cancelled reply prompt once; later boots skip it. */
export function markRestartRecovered(notifyId: string): void {
  const rec = map.get(notifyId)
  if (!rec) throw new Error(`notify registration not found: ${notifyId}`)
  rec.restartRecoveredAt = Date.now()
  try { saveCallbacks() }
  catch (error) { delete rec.restartRecoveredAt; throw error }
}

export function markUnknown(
  notifyId: string,
  buttonId: string | undefined,
  reason: string,
): void {
  const rec = map.get(notifyId)
  if (!rec) throw new Error(`notify registration not found: ${notifyId}`)
  delete rec.resolvedAt
  delete rec.resolvedBy
  rec.unknownAt = Date.now()
  rec.unknownBy = { ...(buttonId !== undefined ? { buttonId } : {}) }
  rec.unknownReason = reason
  delete rec.unknownRecoveredAt
  // Keep the in-memory unknown guard even if this write throws. The caller
  // will also freeze the visible card so an ambiguous external success is not
  // exposed as a retryable button after a local persistence failure.
  saveCallbacks()
}

export type NotifyCallbackSuccessRecord =
  | { state: 'complete' }
  | { state: 'unknown'; detail: string }

/** Record a successful external callback without ever turning an ambiguous
 * local persistence failure into a retryable outcome. */
export function recordCallbackSuccess(
  notifyId: string,
  buttonId: string | undefined,
  openId: string,
): NotifyCallbackSuccessRecord {
  try {
    markResolved(notifyId, buttonId, openId)
    return { state: 'complete' }
  } catch (resolvedError) {
    const resolvedDetail = resolvedError instanceof Error ? resolvedError.message : String(resolvedError)
    let detail = `resolved tombstone persistence failed: ${resolvedDetail}`
    try {
      markUnknown(notifyId, buttonId, detail)
    } catch (unknownError) {
      const unknownDetail = unknownError instanceof Error ? unknownError.message : String(unknownError)
      detail += `; unknown tombstone persistence also failed: ${unknownDetail}`
      const rec = map.get(notifyId)
      if (rec) rec.unknownReason = detail
    }
    return { state: 'unknown', detail }
  }
}

function removeExpired(now: number): number {
  const cutoff = now - MAX_AGE_MS
  let removed = 0
  for (const [id, rec] of map) {
    if (!rec.requestId && !isDispatching(id) && (typeof rec.createdAt !== 'number' || rec.createdAt < cutoff)) {
      map.delete(id)
      removed++
    }
  }
  return removed
}

export function prune(now: number = Date.now()): number {
  const removed = removeExpired(now)
  if (removed > 0) saveCallbacks()
  return removed
}

export interface DispatchResult {
  ok: boolean
  /** Short human-readable reason surfaced in the Feishu toast when
   * `ok===false`. Never a "safe" fallback value — always the actual
   * failure (HTTP status, timeout, network error). */
  detail: string
  /** Optional reply text the caller returned in its 2xx response body
   * (JSON `{text|reply|message}` or plain text). Rendered on the final
   * card so the caller can report an outcome ("已发布 v1.2.3"). Capped
   * at 500 chars; undefined when the caller acked with an empty body. */
  reply?: string
}

/** POST the click payload to the caller's loopback server and await its
 * verdict within {@link CALLBACK_TIMEOUT_MS}. The body is the contract:
 *
 *   {
 *     "notify_id": "nf_...",
 *     "message_id": "om_...",
 *     "project": "feishu",
 *     "button": { "id": "approve", "text": "✅ 通过", "type": "primary" },
 *     "timestamp": 1700000000
 *   }
 *
 * 2xx ⇒ ok; anything else (or a timeout/network error) ⇒ !ok with the
 * real reason. The caller's server must respond fast — this is the
 * host-local, owner-equivalent channel, not a public webhook. */
export async function dispatchCallback(
  reg: NotifyRegistration,
  answer: NotifyButton | NotifyTextResponse,
  _operatorOpenId: string,
): Promise<DispatchResult> {
  // The callback body stays minimal: the caller already knows the project it
  // targeted, and chat_id/open_id must never leave the daemon's own state.
  const payload = {
    notify_id: reg.notifyId,
    message_id: reg.messageId,
    project: reg.project,
    ...(reg.requestId ? { version: reg.appliedVersion } : {}),
    ...('id' in answer
      ? { button: { id: answer.id, text: answer.text, type: answer.type } }
      : { response: { type: 'text', ...answer } }),
    timestamp: Math.floor(Date.now() / 1000),
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CALLBACK_TIMEOUT_MS)
  try {
    const res = await localFetch(reg.callbackUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    if (res.status >= 200 && res.status < 300) {
      // Capture an optional reply the caller surfaced in its 2xx body.
      // JSON `{text|reply|message}` or plain text — capped at 500 chars
      // so a runaway response can't bloat the card. Unparseable/empty ⇒
      // no reply (the standard "反馈已送达" marker still renders).
      let reply: string | undefined
      try {
        const raw = (await res.text()).trim()
        if (raw.startsWith('{')) {
          const obj = JSON.parse(raw) as any
          const r = typeof obj?.text === 'string' ? obj.text
            : typeof obj?.reply === 'string' ? obj.reply
            : typeof obj?.message === 'string' ? obj.message
            : ''
          if (r.trim()) reply = r.trim().slice(0, 500)
        } else if (raw) {
          reply = raw.slice(0, 500)
        }
      } catch {
        // body not parseable — treat as no reply
      }
      return { ok: true, detail: `${res.status}`, reply }
    }
    let body = ''
    try { body = (await res.text()).slice(0, 120) } catch {}
    return { ok: false, detail: `HTTP ${res.status}${body ? ` ${body}` : ''}` }
  } catch (e: any) {
    if (e?.name === 'AbortError') {
      return { ok: false, detail: `回调超时 ${CALLBACK_TIMEOUT_MS}ms(本地服务未在窗口内 2xx)` }
    }
    return { ok: false, detail: `回调失败: ${String(e?.message ?? e).slice(0, 160)}` }
  } finally {
    clearTimeout(timer)
  }
}

/** Test-only: redirect persistence at a temp file and clear the
 * in-memory map so the suite runs hermetically — never clobbers the
 * user's real `notify-callbacks.json`. Production paths never call this;
 * they use {@link loadCallbacks} / {@link register} against
 * {@link NOTIFY_CALLBACKS_FILE}. */
export function __setStoreFileForTest(file: string, clearMemory = true): void {
  storeFile = file
  if (clearMemory) {
    map.clear()
    dispatching.clear()  // simulate a full process restart
    notifyLocks.clear()
  }
}

/** 测试专用的待回复 chatId 集合 —— **仅测试钩子写入,生产路径不写**。
 * 真实回复态一律来自 {@link pendingRepliesForChat}(持久化的 `replyState`),
 * 该集合只是给单测一个不落盘的快捷开关(01-REVIEW IN-03)。 */
const testPendingReplies = new Set<string>()

/** 是否有进行中的通知回复占用该群的文本输入。
 * 1 参:boolean —— 查真实 replyState(waiting/sending 且未 resolved/未
 * unknown),测试钩子仅作叠加;session-ask 输入优先级与 daemon 路由走此形态。
 * 2 参(上游 ae411a6 形态):返回该 openId 名下的注册记录,供审计/上游单测使用。 */
export function findPendingReply(chatId: string): boolean
export function findPendingReply(chatId: string, openId: string): NotifyRegistration | undefined
export function findPendingReply(chatId: string, openId?: string): boolean | NotifyRegistration | undefined {
  if (!chatId) return openId === undefined ? false : undefined
  const real = pendingRepliesForChat(chatId)
    .find(rec => openId === undefined || rec.replyState?.openId === openId)
  if (openId !== undefined) return real
  return real !== undefined || testPendingReplies.has(chatId)
}

/** Test-only: 驱动 findPendingReply 的回复态,并做整集合复位 ——
 * `active=false` 清空该 chat 的测试集合与真实 `replyState`,使连续用例
 * 不互相污染(01-REVIEW IN-03)。生产路径无人调用。 */
export function __setPendingReplyForTest(chatId: string, active: boolean): void {
  if (active) {
    testPendingReplies.add(chatId)
    return
  }
  testPendingReplies.delete(chatId)
  for (const rec of map.values()) {
    if (rec.chatId === chatId) delete rec.replyState
  }
}

/** Build the pull-result payload for `GET /notify/result/<id>`. Pure
 * function over a registration — extracted so the HTTP handler stays
 * thin and the shape is unit-testable. `resolved:false` while pending;
 * once frozen, the chosen button (id+text+type) and resolve timestamp are
 * included so a stateless caller has the verdict. The operator's open_id is
 * deliberately not exposed: /notify is reachable by any local process. */
export function buildNotifyResult(reg: NotifyRegistration): object {
  const resolved = !!reg.resolvedAt
  const unknown = !!reg.unknownAt
  const buttonId = reg.resolvedBy?.buttonId ?? reg.unknownBy?.buttonId
  const button = buttonId ? reg.buttons.find((b) => b.id === buttonId) : undefined
  const response = reg.replyState?.response
  const verdict = buttonId !== undefined
    ? { button: button ? { id: button.id, text: button.text, type: button.type } : { id: buttonId } }
    : response ? { response: { type: 'text', ...response } } : {}
  return {
    notify_id: reg.notifyId,
    project: reg.project,
    message_id: reg.messageId,
    resolved,
    unknown,
    ...(reg.requestId ? {
      request_id: reg.requestId,
      transport_state: reg.transportState,
      version: reg.desiredVersion,
      applied_version: reg.appliedVersion,
    } : {}),
    ...(reg.replyState ? {
      reply: {
        status: resolved && buttonId === undefined ? 'resolved'
          : unknown && buttonId === undefined ? 'unknown' : reg.replyState.status,
        prompt_message_id: reg.replyState.promptMessageId,
        ...(reg.replyState.cancelReason ? { cancel_reason: reg.replyState.cancelReason } : {}),
        ...(reg.replyState.error ? { error: visibleDetail(reg.replyState.error) } : {}),
      },
    } : {}),
    ...(resolved
      ? {
          ...verdict,
          resolved_at: reg.resolvedAt,
        }
      : {}),
    ...(unknown
      ? {
          ...verdict,
          unknown_at: reg.unknownAt,
          unknown_reason: reg.unknownReason === undefined ? undefined : visibleDetail(reg.unknownReason),
        }
      : {}),
  }
}

/** Failure details can quote Feishu errors or local persistence errors (state
 * file paths); the pull result is readable by any local process. Same rule as
 * the /notify error responses, log_id included. The card keeps the original
 * text for the person who clicked. */
function visibleDetail(text: string): string {
  return redactFeishuDiagnostic(redactMemberIds(text))
}
