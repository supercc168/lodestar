import { networkFetch } from './network'
/**
 * Feishu Card Kit v1 wrapper.
 *
 * Endpoints used (base = <OPEN_API_BASE>/cardkit/v1; 飞书缺省 open.feishu.cn,
 * Lark 为 open.larksuite.com，见 feishu-endpoint.ts):
 *   POST   /cards/id_convert                              message_id → card_id
 *   POST   /cards/:card_id/elements                       add element
 *   PUT    /cards/:card_id/elements/:element_id           replace element
 *   DELETE /cards/:card_id/elements/:element_id           remove element
 *   PATCH  /cards/:card_id/settings                       toggle streaming_mode etc.
 *
 * Per-card invariants enforced here:
 *   - `sequence` is monotonically increasing per card_id
 *   - all writes for a card are serialized through a Promise queue
 */

import { createHash, randomUUID } from 'node:crypto'
import { getTenantToken } from './feishu'
import { config } from './config'
import { isFeishuPathId, openApiBaseFor } from './feishu-endpoint'
import { FeishuRequestError, FeishuRecoveryWindow, feishuRetryAfterMs, isTransientFeishuError, readFeishuResponse, withFeishuRetry } from './feishu-retry'
import { log, logError, logDiagnostic } from './log'
import { ELEMENTS, FEISHU_CARD_MAX_TABLES, countTablesInCardElement, neutralizeMarkdownImagesInCard } from './cards/elements'

const BASE = `${openApiBaseFor(config.feishu.domain)}/cardkit/v1`
const CARDKIT_FETCH_TIMEOUT_MS = 15_000
const MAX_CARD_REQUESTS_PER_SECOND = 10
// A consumed UUID/duplicate after an ambiguous response can arrive while the
// upstream service is still recovering. Keep confirmation in the same queue
// slot, and give the upstream time to recover before confirming the state.
const MUTATION_CONFIRM_DELAY_MS = 5_000
const OPAQUE_REPLACE_RETRY_DELAY_MS = 250

const ID_CONVERT_RETRY_DELAYS_MS = [0, 250, 750, 1500]
/** Transient transport failures (TypeError: fetch failed / ECONNRESET / …)
 * get a short retry burst inside the per-card queue before we surface them.
 * These are NOT Feishu capacity signals — rotating cards cannot fix them,
 * and counting them toward the mid-turn failure-rotate cap is what turned
 * etmmo footer ticker blips into log-only turns (2026-07-25/26). */
const NETWORK_RETRY_DELAYS_MS = [200, 500]
/** Footer is a single stable element rewritten every second for the phase
 * ticker. A failed footer tick must skip/degrade — never escalate to the
 * card-level onFailure → mid-turn rotate path. */
const FOOTER_ELEMENT_ID = ELEMENTS.footer

/** 元素插入位置(上游 378f4a4)。失败的 add 必须记住原始 placement,后续同
 * id 的更新才能在原位重建最新内容,而不是 PUT 一个远端不存在的幽灵元素。 */
export interface ElementPlacement {
  type?: 'append' | 'insert_before' | 'insert_after'
  targetElementId?: string
}

// Card Kit limits the complete card to 30 KB. Keep room for the final footer,
// preview and server-side markup. Only conversation cards can replay a write.
const CONVERSATION_PAGE_BYTES = 26_000

export interface ConversationPage {
  card: { body: { elements: object[] } }
  /** True only if the owner can rebuild this element on a continuation card. */
  deferOverflow: (elementId: string, reserved: Iterable<string>) => boolean
}

/** Account for the actual outbound JSON, including the initial user panel. Reserve
 * at enqueue time so a burst of tools or a synchronous turn close cannot outrun
 * pagination. Repeated PUTs share a slot; keep its high-water mark until all
 * pending writes settle, then charge only the last confirmed version. */
class PageBudget {
  private readonly slots = new Map<string, { written: number; reserved: number; writtenTables: number; reservedTables: number; pending: number }>()
  private readonly deferOverflow: ConversationPage['deferOverflow']
  private total: number
  private totalTables: number
  private forwarding = false

  constructor(page: ConversationPage) {
    this.deferOverflow = page.deferOverflow
    const card = neutralizeMarkdownImagesInCard(page.card)
    this.total = Buffer.byteLength(JSON.stringify(card))
    this.totalTables = countTablesInCardElement(card)
    for (const element of card.body.elements) {
      const id = (element as { element_id?: string }).element_id
      if (!id) continue
      const bytes = Buffer.byteLength(JSON.stringify(element)) + 1 // array separator
      const tables = countTablesInCardElement(element)
      this.slots.set(id, { written: bytes, reserved: bytes, writtenTables: tables, reservedTables: tables, pending: 0 })
    }
  }

  needsPageForFinalElement(element: object): boolean {
    if (this.slots.size <= 1) return false // only the footer has an ID on a blank continuation
    const safe = neutralizeMarkdownImagesInCard(element)
    return this.total + Buffer.byteLength(JSON.stringify(safe)) + 1 > CONVERSATION_PAGE_BYTES
      || (this.totalTables > 0 && this.totalTables + countTablesInCardElement(safe) > FEISHU_CARD_MAX_TABLES)
  }

  reserve(id: string | undefined, element: object, replayable: boolean) {
    const bytes = Buffer.byteLength(JSON.stringify(element)) + 1
    const tables = countTablesInCardElement(element)
    const existing = id ? this.slots.get(id) : undefined
    const slot = existing ?? { written: 0, reserved: 0, writtenTables: 0, reservedTables: 0, pending: 0 }
    const growth = Math.max(0, bytes - slot.reserved)
    const tableGrowth = Math.max(0, tables - slot.reservedTables)
    const otherTables = this.totalTables - slot.reservedTables
    // Don't let a small, later tool jump ahead of one already moving to the
    // next page. Existing placeholders can still finish on their own page.
    const full = (growth > 0 && this.total + growth > CONVERSATION_PAGE_BYTES)
      || (tableGrowth > 0 && otherTables > 0 && this.totalTables + tableGrowth > FEISHU_CARD_MAX_TABLES)
    if (id && replayable && (full || (this.forwarding && !existing)) && this.deferOverflow(id, this.slots.keys())) {
      this.forwarding = true
      return false
    }
    if (id) this.slots.set(id, slot)
    this.total += growth
    this.totalTables += tableGrowth
    slot.reserved += growth
    slot.reservedTables += tableGrowth
    slot.pending++
    return (landed: boolean, landedBytes = bytes, landedTables = tables) => {
      if (landed) {
        slot.written = landedBytes
        slot.writtenTables = landedTables
      }
      if (--slot.pending > 0) return
      this.total += slot.written - slot.reserved
      this.totalTables = Math.max(0, this.totalTables + slot.writtenTables - slot.reservedTables)
      slot.reserved = slot.written
      slot.reservedTables = slot.writtenTables
      if (id && !slot.written) this.slots.delete(id)
    }
  }

  remove(id: string): void {
    const slot = this.slots.get(id)
    if (!slot) return
    slot.written = 0
    slot.writtenTables = 0
    if (slot.pending) return
    this.total -= slot.reserved
    this.totalTables = Math.max(0, this.totalTables - slot.reservedTables)
    this.slots.delete(id)
  }
}

interface CardState {
  cardId: string
  /** The same remote entity keeps its sequence and rate limit across a local re-registration. */
  transport: { sequence: number; rateLimit: CardKitRateLimit }
  queue: Promise<void>
  page?: PageBudget
  /** Live count of elements on the card. Initialised by
   * `recordCardCreated` from the initial body, then incremented in addElement's success branch and
   * decremented in deleteElement's. Used by session to pre-empt the
   * Card Kit component-count ceiling (300305, sometimes nested in 300315)
   * — once
   * the count climbs into the danger zone, session rotates a new card
   * mid-turn before the next addElement would 400. Approximate (a failed
   * addElement won't bump it, so the count tracks "elements Feishu
   * believes exist" not "elements we tried to create"). */
  elementCount: number
  /** Per-element table counts confirmed on this card (Feishu Card 2.0 caps at 5). */
  elementTables: Map<string, number>
  /** Tables on initial card elements that carry no element_id. */
  untrackedInitialTables: number
  /** Hashes of successfully written body elements, without card-local IDs
   * (上游 378f4a4). Used to recognize an unchanged rejected payload across
   * replacement cards: footer timing/status changes do not count as content
   * progress, so the footer element never registers here. Per-card and
   * dropped on `dispose`. */
  contentFingerprints: Map<string, string>
  /** element_ids that must no longer receive writes. Usually this means
   * `addElement` was rejected by Feishu, so the element does NOT exist on Feishu's
   * side and every subsequent `replaceElement`/`deleteElement`
   * would 300313/300121. Per-card and dropped on `dispose`, so a rotated-to
   * fresh card starts clean.
   * 三态(上游 378f4a4):dead 只是「最新内容未落地或已删除」的一半 —— 失败
   * 但可恢复的元素(见 failedAdds/failedReplacements)仍允许后续写入;
   * 只有「显式删除」才彻底短路。 */
  deadElements: Set<string>
  /** Missing adds retain their original placement so a later tool/result
   * update can create the latest element instead of PUTting a phantom ID.
   * Failed PUTs still have a remote element and may be retried; explicitly
   * deleted elements must remain unwritable. (上游 378f4a4) */
  failedAdds: Map<string, ElementPlacement>
  /** POSTs whose outcome is unknown after a transport/server error. Only
   * these IDs may reconcile a duplicate response with an authoritative PUT.
   * (上游 4185808) */
  uncertainAdds: Set<string>
  /** Successfully accounted POSTs, so reconciliation cannot double-count an
   * element that was already confirmed before a later ambiguous add.
   * (上游 4185808) */
  confirmedAdds: Set<string>
  /** Failed PUTs may be retried; explicitly deleted elements must remain
   * unwritable. (上游 378f4a4) */
  failedReplacements: Set<string>
  /** Card-level write kill-switch (see markCardWriteDead). Once set, every
   * write op short-circuits to a resolved promise — no HTTP, no onFailure.
   * Session flips this when it hits the failure-rotate cap and goes
   * log-only: without it, the per-second footer ticker and stream handlers
   * keep hammering the unwritable card (2026-07-04: 663 × code=300308 in
   * 11 minutes against one dead card). */
  writeDead?: boolean
  /** Synchronous enqueue gate set by dispose before draining the queue. */
  closing?: boolean
  /** Card-level write-failure callback, set by recordCardCreated. Invoked
   * by any cardkit write op that fails even after the streaming-closed
   * reopen+retry (and network retries); the session uses it to decide
   * whether to rotate (see Session.onCardWriteFailure). Not fired for
   * deletes (a failed delete is harmless — it doesn't block new content)
   * or for footer replaceElement unless the caller explicitly requests
   * notification (phase ticker must degrade in place, not burn mid-turn
   * rotate budget; replaceElementResult 的失败分类契约走显式 true 通道)。 */
  onFailure?: CardWriteFailureHandler
  /** Fired after a successful addElement only. Session uses this to clear
   * the failure-rotate streak once real content lands on the live card
   * (footer ticks must not reset the streak — they run every second). */
  onSuccess?: () => void
}

/** Why a cardkit write failed after local retries. `network` means no Feishu
 * business code (fetch/TCP/DNS); session must not mid-turn-rotate on it.
 * `api` is any Feishu cardkit business rejection (capacity, sequence, etc.). */
export type CardWriteFailureKind = 'network' | 'api'

/** Structured write-failure context (上游 4185808 主题 A). Carries the
 * failing card/operation/element plus the Feishu business code, HTTP status
 * and log id — enough for session to make an error-code-level rotate
 * decision and emit a redacted user-visible diagnostic (never interpolate
 * `message` into user-facing text: it may echo the raw API response). */
export interface CardWriteFailure {
  cardId: string
  operation: string
  elementId?: string
  targetElementId?: string
  code?: number
  httpStatus?: number
  logId?: string
  message: string
  /** Preserve the transport classification before dropping the original cause. */
  transient?: boolean
  /** Original upstream message, before adding HTTP/request diagnostics. */
  apiMessage?: string
  /** Attempted body content, including the rejected element, independent of
   * card IDs, element renumbering and footer timers. Capacity failures only
   * (上游 378f4a4) — session 层用它识别「同一个载荷又被拒了一次」,非容量
   * 失败带这个字段会吞掉诊断。 */
  capacityFingerprint?: string
  /** Optional plain-text summary included in the merged failure alert when
   * card recovery could not land a terminal element. */
  fallbackText?: string
}

export interface ReplaceElementOptions {
  notifyCardFailure?: boolean
  compactElement?: object | (() => object)
  reinsertPlacement?: ElementPlacement | (() => ElementPlacement)
  allowDeleteReinsert?: boolean
  fallbackText?: string | (() => string)
}

export interface CardWriteResult {
  landed: boolean
  failure?: CardWriteFailure
}

interface CardKitRequestError extends Error {
  code?: number
  httpStatus?: number
  logId?: string
  apiMessage?: string
}

/** Unified failure payload (本地 kind 模型 4185808 分层 + 上游结构化明细)。
 * `meta` 自身就是一份 CardWriteFailure(含 cardId/code/httpStatus/logId/
 * message/apiMessage/capacityFingerprint),因此读 meta.cardId 的旧式
 * (code, failure) 调用方与读 meta.kind 的新式调用方拿到同一份数据;
 * `failure` 是同一对象的自引用别名,保留 (code, meta.failure) 写法。 */
export interface CardWriteFailureMeta extends CardWriteFailure {
  kind: CardWriteFailureKind
  failure: CardWriteFailure
}

/** Card-level / per-call failure callback. `code` is the Feishu business
 * code when kind=api; undefined for pure network failures and short-circuits.
 * Second arg is optional so older call sites (`code => ...`) keep working. */
export type CardWriteFailureHandler = (code?: number, meta?: CardWriteFailureMeta) => void

/** Legacy "code shape looks like element-ceiling" check. `300315` is only a
 * generic add-failure wrapper — for the authoritative rotate decision use
 * `isElementLimitFailure` (needs the failure message to confirm a real
 * nested 300305). Kept for give-up copy branching where any 3003x5 shape
 * reads as "元素超限". */
export function isElementLimitCode(code?: number): boolean {
  return code === 300305 || code === 300315
}

/** `300305` is the actual component-count ceiling. `300315` only means
 * "failed to add element" and also wraps deterministic payload failures
 * such as duplicate/invalid element IDs (`300301`). Only classify a
 * `300315` as card-full when its nested diagnostic explicitly names
 * `300305` or an element/component count overflow. (上游 4185808) */
export function isElementLimitFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message'>,
): boolean {
  if (code === 300305 || code === 11310) return true
  if (code !== 300315 && code !== 300121 && code !== 230099) return false
  const message = failure?.message ?? ''
  return /(?:(?:err)?code\s*[:=]\s*(?:300305|11310)\b|number of card components[^\n.]{0,60}exceed|\bcard table number over limit\b)/i.test(message)
}

/** `300315` 的 Duplicate ID 内嵌形态:元素已存在(可能此前 ACK 丢失)。
 * 只有「本轮观察过 ambiguous 尝试」时它才授权一次对账 PUT(上游 4185808)。 */
export function isDuplicateElementFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message'>,
): boolean {
  // The insert endpoint also returns 300301 directly. The code alone is
  // ambiguous: it can describe an invalid element_id rather than a duplicate.
  if (code !== 300315 && code !== 300301) return false
  return /\bduplicate\s+(?:element[\s_]*)?id\b/i
    .test(failure?.message ?? '')
}

/** Feishu total-card payload ceiling (`200860 card over max size`). Distinct
 * from element-count limits: a card with ~40 panels can still 200860 if each
 * panel carries a fat command/stdout dump. Session treats this the same as
 * "card is full" for mid-turn rotate, and renderers must also clamp content
 * so a single oversized element doesn't burn the rotate budget on every card. */
export function isCardSizeLimitCode(code?: number): boolean {
  return code === 200860
}

/** `200860` is the total-card payload ceiling. `300315` is a generic add
 * wrapper and may nest `200860` / `card over max size` the same way it
 * nests `300305`. Direct 200860 plus that nested diagnostic are capacity;
 * schema/content wrappers (300301 duplicate-id, elementID format, …) are not.
 * 本地保留与 isElementLimitFailure 并列的拆分，不引入上游 isCardCapacityFailure
 * 重命名（9493684 只摘行为）。 */
export function isCardSizeLimitFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message'>,
): boolean {
  if (code === 200860) return true
  if (code !== 300315 && code !== 300121 && code !== 230099) return false
  const message = failure?.message ?? ''
  return /(?:(?:err)?code\s*[:=]\s*200860\b|\bcard over max size\b)/i.test(message)
}

/** Remote target element is gone (direct 300313 or 300121 carrying missing-element diagnostics). */
export function isMissingElementFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message' | 'apiMessage'>,
): boolean {
  if (code === 300313) return true
  if (code !== 300121) return false
  const combined = `${failure?.apiMessage ?? ''}\n${failure?.message ?? ''}`
  return /(?:code\s*[:=]\s*300313\b|\belement(?:_id)?\b[^\n.]{0,40}\b(?:does not exist|not exist|not found|missing)\b|\bcan'?t find element\b)/i.test(combined)
}

/** Feishu's generic 300121 ("Failed to replace element" / "Failed to replace component")
 * carries no inner subcode or specific validation message and often fires on rapid
 * POST -> PUT transitions right after element insertion. Specific diagnostics
 * (capacity, missing element, 300301/length/schema validation, corruption) return false. */
export function isOpaqueReplaceFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message' | 'apiMessage'>,
): boolean {
  if (code !== 300121) return false
  if (isCardCapacityFailure(code, failure) || isMissingElementFailure(code, failure)) return false
  const extracted = failure?.apiMessage?.trim()
    ?? /\bmessage=(.*?)(?:\s+log_id=\S+)?$/i.exec(failure?.message ?? '')?.[1]?.trim()
    ?? failure?.message?.trim()
    ?? ''
  if (!extracted || extracted === 'MISS') return true
  return /^(?:failed to replace (?:element|component)s?|替换(?:元素|组件)失败)[.!]?$/i.test(extracted)
}

/** Confirmed card-full: component ceiling or payload ceiling, including
 * those codes nested inside a 300315 add wrapper. 上游 4185808 的整卡容量
 * 判定;本地既有的两个拆分判定同时保留(测试直接断言拆分函数)。 */
export function isCardCapacityFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message'>,
): boolean {
  return isElementLimitFailure(code, failure) || isCardSizeLimitFailure(code, failure)
}

/** Any "this card can't take more content" signal — element count or bytes. */
export function isCardCapacityCode(code?: number): boolean {
  return isElementLimitCode(code) || isCardSizeLimitCode(code)
}

/** True when the failure has no Feishu business `code` — pure transport
 * (TypeError: fetch failed, ECONNRESET, undici connect timeout, DNS, …).
 * Feishu API rejections always attach a numeric `code` on the Error. */
export function isNetworkError(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return true
  const code = (e as { code?: unknown }).code
  return typeof code !== 'number'
}

const cards = new Map<string, CardState>()

interface SummaryState {
  latest: string
  lastSent: string
  timer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
}
const summaryStates = new Map<string, SummaryState>()
const SUMMARY_FLUSH_MS = 1500

function state(cardId: string): CardState {
  const current = cards.get(cardId)
  if (!current) throw new Error(`cardkit card is not registered: ${cardId}`)
  return current
}

/** Closed or unregistered cards cannot accept writes. Ownership comes from
 * the live registry (recordCardCreated 建、dispose 删),所以历史淘汰永远
 * 不会误复活旧卡,未知卡也不会被写操作凭空建出 bookkeeping 并对已关流的
 * 卡发真实 HTTP (上游 ec149d7)。Late async writers (promises landing
 * after turn close) check this before scheduling writes. */
export function isDisposed(cardId: string): boolean {
  return !cards.has(cardId)
}

export function recordCardCreated(
  cardId: string,
  initial: number | ConversationPage,
  onFailure?: CardWriteFailureHandler,
  onSuccess?: () => void,
): void {
  const previous = cards.get(cardId)
  cancelSummary(cardId)
  const elementTables = new Map<string, number>()
  let untrackedInitialTables = 0
  if (typeof initial !== 'number') {
    const safeCard = neutralizeMarkdownImagesInCard(initial.card)
    for (const element of safeCard.body.elements) {
      const tables = countTablesInCardElement(element)
      if (tables <= 0) continue
      const id = (element as { element_id?: string }).element_id
      if (typeof id === 'string' && id) elementTables.set(id, tables)
      else untrackedInitialTables += tables
    }
  }
  cards.set(cardId, {
    cardId,
    transport: previous?.transport ?? { sequence: 0, rateLimit: new CardKitRateLimit() },
    queue: previous?.queue ?? Promise.resolve(),
    elementCount: typeof initial === 'number' ? initial : initial.card.body.elements.length,
    elementTables,
    untrackedInitialTables,
    page: typeof initial === 'number' ? undefined : new PageBudget(initial),
    contentFingerprints: new Map(),
    deadElements: new Set(),
    failedAdds: new Map(),
    uncertainAdds: new Set(),
    confirmedAdds: new Set(),
    failedReplacements: new Set(),
    onFailure,
    onSuccess,
    closing: false,
  })
}

function capElementForCardTables<T extends object>(s: CardState, element: T, elementId?: string): T {
  let used = s.untrackedInitialTables
  for (const [id, count] of s.elementTables) {
    if (id !== elementId) used += count
  }
  const available = Math.max(0, FEISHU_CARD_MAX_TABLES - used)
  if (countTablesInCardElement(element) <= available) return element
  return neutralizeMarkdownImagesInCard(element, { maxTables: available })
}

/** A background job can outlive the main reply. Keep the queue and sequence
 * for late panel writes without retaining the whole turn via its callbacks. */
export function releaseTurnReferences(cardId: string): void {
  const s = cards.get(cardId)
  if (!s) return
  s.onFailure = undefined
  s.page = undefined
}

/** Read the live element count maintained by addElement/deleteElement.
 * Returns 0 if the card has no state yet (which is also the right answer
 * for "this card has no elements that we know about"). */
export function getElementCount(cardId: string): number {
  return cards.get(cardId)?.elementCount ?? 0
}

/** A turn can end without a block-stop event. Check its buffered final
 * paragraph before close takes a fixed card ID for the terminal transaction. */
export function needsPageForFinalElement(cardId: string, element: object): boolean {
  const s = cards.get(cardId)
  return !s?.closing && !!s?.page?.needsPageForFinalElement(element)
}

/** Body elements whose latest content actually landed (上游 378f4a4). Session
 * uses these IDs to distinguish completed output left on an old page from live
 * content that is rebuilt on every replacement card. Unknown cards return an empty list. */
export function getWrittenContentElementIds(cardId: string): string[] {
  const s = cards.get(cardId)
  return s ? [...s.contentFingerprints.keys()].filter(id => !s.deadElements.has(id)) : []
}

/** The card already shows exactly this element: its last confirmed write had the same content. */
export function hasLandedContent(cardId: string, elementId: string, element: object): boolean {
  const s = cards.get(cardId)
  return !!s && !s.deadElements.has(elementId)
    && s.contentFingerprints.get(elementId) === contentFingerprint(neutralizeMarkdownImagesInCard(element))
}

/** True if `elementId` was recorded dead on this card (its addElement was
 * rejected, so the element doesn't exist on Feishu). Mid-turn rotation reads
 * this for tool panels: dead ⇒ rebuild on the fresh card, alive ⇒ leave it on
 * the old card. 三态下 failedAdds/failedReplacements 仍可写,由
 * isElementDeleted 区分「显式删除」。 */
export function isDeadElement(cardId: string, elementId: string): boolean {
  return cards.get(cardId)?.deadElements.has(elementId) ?? false
}

/** True if the element's last add/replace failed but CardKit kept its
 * placement/recovery state, so a later write can rebuild it in place
 * (上游 378f4a4 三态)。close 的正文收尾靠它区分「可补写」与「已彻底删除」,
 * 避免给永远写不进去的元素再花一个恢复窗口。 */
export function isElementRebuildable(cardId: string, elementId: string): boolean {
  const s = cards.get(cardId)
  return Boolean(s && (s.failedAdds.has(elementId) || s.failedReplacements.has(elementId)))
}

/** True if this element's initial POST was confirmed on the card. */
export function wasConfirmedAdded(cardId: string, elementId: string): boolean {
  return cards.get(cardId)?.confirmedAdds.has(elementId) ?? false
}

/** True once the card stopped accepting writes (log-only / rotate give-up).
 * 收尾靠它区分「还能补写的卡」与「整卡已放弃」:后者不能再按元素已落地
 * 与否来判断正文是否可见。 */
export function isCardWriteDead(cardId: string): boolean {
  return cards.get(cardId)?.writeDead === true
}

/** A duplicate-id add may mean the element landed but the acknowledgement
 * was lost/raced. Allow one checked PUT reconciliation against that id.
 * (上游 4185808) */
export function clearDeadElementForReconcile(cardId: string, elementId: string): void {
  const s = cards.get(cardId)
  s?.deadElements.delete(elementId)
  // 对账 = 「可能其实落了」:失败可恢复标记同样清掉,否则三态里仍被判为
  // 失败元素(上游 378f4a4)。
  s?.failedAdds.delete(elementId)
  s?.failedReplacements.delete(elementId)
}

/** Stop all future writes to this card. Idempotent; cleared only by
 * dispose (a rotated-to fresh card has its own state). Covers both new
 * enqueues and already-queued tasks that haven't reached the wire yet
 * (each op re-checks the flag when it runs). */
export function markCardWriteDead(cardId: string): void {
  const s = cards.get(cardId)
  if (!s || s.closing) return
  s.writeDead = true
  cancelSummary(cardId)
}

/** One queued write, including retries, any TTL reopen and a possible POST
 * reconciliation. The transport is shared by all writes to one card. */
class CardWriteWindow extends FeishuRecoveryWindow {
  reconcilingAdd = false
  insertionTarget?: string

  constructor(readonly card: CardState) { super() }

  nextSeq(): number { return ++this.card.transport.sequence }
}

export class CardKitRateLimit {
  private readonly starts: number[] = []

  /** Serialization alone doesn't enforce Feishu's rolling 10 requests/s
   * limit. Count each physical request after token acquisition, allowing a
   * short burst without delaying light traffic or writes to other cards. */
  async waitForSlot(recovery: FeishuRecoveryWindow): Promise<void> {
    const { starts } = this
    while (starts.length >= MAX_CARD_REQUESTS_PER_SECOND) {
      const delay = starts[0]! + 1000 - Date.now()
      if (delay <= 0 || delay > 1000) { // elapsed or wall clock moved backwards
        starts.shift()
        break
      }
      await sleep(recovery.timeoutMs(delay))
    }
    recovery.timeoutMs(CARDKIT_FETCH_TIMEOUT_MS)
    starts.push(Date.now())
  }
}

function markElementDead(s: CardState, elementId: string): void {
  s.deadElements.add(elementId)
}

/** 三态判定(上游 378f4a4):显式删除/永久失效 = 已标 dead 且不在「失败可
 * 恢复」的两个集合里。失败的 add(有 placement 可重建)与失败的 PUT(可重试)
 * 都不算删除,后续写入必须放行;只有真正删除过的元素才彻底短路。 */
function isElementDeleted(s: CardState, elementId: string): boolean {
  return s.deadElements.has(elementId)
    && !s.failedAdds.has(elementId)
    && !s.failedReplacements.has(elementId)
}

/** 对元素 payload 做稳定序列化后取哈希(上游 378f4a4):剥掉所有层级的
 * `element_id`,所以同一内容的元素重新编号不改变指纹;不含 card_id、不含卡内
 * 序号 —— 同一内容在不同卡上得到同一指纹。仅哈希进内存/日志,正文不落日志。 */
function contentFingerprint(element: object): string {
  return createHash('sha256').update(JSON.stringify(element, (key, value) =>
    key === 'element_id' ? undefined : value,
  )).digest('hex')
}

/** 把该卡已登记的内容指纹 + 本次尝试的指纹合并排序后再哈希(上游 378f4a4):
 * 指纹描述「整张卡尝试写入的正文」,而不是单个元素,所以换卡重建同一批内容
 * 时得到同一结果。排除本次尝试的元素 id(覆盖写不得把旧版本算进来),
 * footer 不参与(footer 每秒重写,参与了「同一内容」就永不稳定)。 */
function attemptedContentFingerprint(s: CardState, elementId?: string, fingerprint?: string): string {
  const contents = [...s.contentFingerprints]
    .filter(([id]) => id !== elementId)
    .map(([, hash]) => hash)
  if (fingerprint && elementId !== FOOTER_ELEMENT_ID) contents.push(fingerprint)
  return createHash('sha256').update(contents.sort().join('\n')).digest('hex')
}

async function call(method: string, path: string, body: object, recovery: FeishuRecoveryWindow, onAttemptFailure?: (error: unknown) => void): Promise<any> {
  // Mutations carry a sequence; id_convert is a lookup and has no UUID field.
  // Freeze the whole mutation before retrying: a lost acknowledgement must
  // resend the same UUID, sequence and content for Feishu's idempotency check.
  // A TTL reopen invokes call again, so that new operation gets a fresh UUID.
  const payload = body ? JSON.stringify({
    ...body,
    ...('sequence' in body ? { uuid: randomUUID() } : {}),
  }) : undefined
  const label = `cardkit ${method} ${path}`
  return withFeishuRetry(label, async () => {
    const token = await getTenantToken(recovery)
    if (recovery instanceof CardWriteWindow) await recovery.card.transport.rateLimit.waitForSlot(recovery)
    const signal = AbortSignal.timeout(recovery.timeoutMs(CARDKIT_FETCH_TIMEOUT_MS))
    let res: Response | undefined
    try {
      res = await networkFetch(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(payload !== undefined ? { body: payload } : {}),
        signal,
      })
      return (await readFeishuResponse(res, label))?.data
    } catch (error) {
      // node-fetch turns deadline expiry into AbortError, including body reads.
      // Restore the owned timeout reason; arbitrary cancellation is not retried.
      if (signal.aborted && signal.reason?.name === 'TimeoutError') error = signal.reason
      if (res && error instanceof FeishuRequestError) Object.assign(error, { httpStatus: res.status })
      onAttemptFailure?.(error)
      throw error
    }
  }, { api: 'cardkit', recovery }).catch((error: unknown) => {
    // 上游恢复窗口已耗尽时,失败即便仍是 transient 类也是 FINAL(60s 预算
    // 已整体花完):标记后外层 withNetworkRetry 突发不再重试(见其注释)。
    if (recovery.remainingMs() <= 0) markRecoveryExhausted(error)
    throw error
  })
}

/** Feishu has seen this mutation before: its UUID is consumed (200770), or its
 * sequence is no longer newer than the card's (300317, what a retry gets when
 * the first attempt advanced the card but its acknowledgement was lost). */
function isRepeatedMutationFailure(error: unknown): boolean {
  return error instanceof FeishuRequestError && [200770, 300317].includes(Number(error.code))
}

function isAmbiguousMutationFailure(error: unknown): boolean {
  // Being a repeat rejects this attempt; it says nothing about whether the
  // previous attempt actually applied the content.
  if (isRepeatedMutationFailure(error)) return false
  if (error instanceof FeishuRequestError) {
    // Rate limits and interaction-in-progress rejections did not commit it. A
    // malformed 2xx acknowledgement, however, cannot prove it was rejected.
    if (error.status === 429 || error.code === 99991400 || error.code === 230020 || error.code === 200810) return false
    if (error.status !== undefined && error.status >= 200 && error.status < 300 && error.code === undefined) return true
  }
  return isTransientFeishuError(error, { api: 'cardkit' })
}

/** PUT and settings PATCH assign an absolute state. After an ambiguous attempt
 * whose retry is rejected as a repeat, confirm with a new identity inside the
 * same queue slot and recovery deadline. Each identity needs its own evidence of
 * an uncertain response; that rejection alone never authorizes a new write. */
async function callStateMutation(method: 'PUT' | 'PATCH', path: string, body: object, recovery: CardWriteWindow): Promise<void> {
  let confirming = false
  for (;;) {
    let uncertain = false
    try {
      await call(method, path, { ...body, sequence: recovery.nextSeq() }, recovery, error => {
        if (isAmbiguousMutationFailure(error)) uncertain = true
      })
      if (confirming) log('cardkit uncertain write confirmed')
      return
    } catch (error) {
      if (!uncertain || !isRepeatedMutationFailure(error)) throw error
      if (!await recovery.waitForRetry(`cardkit confirm ${method} ${path}`, error, MUTATION_CONFIRM_DELAY_MS)) throw error
      confirming = true
    }
  }
}

/** The live plan and task board can still be queued when subsequent elements
 * choose their anchor. If its insertion failed, use the next live panel or
 * the footer. A failed PUT leaves its original anchor in place. */
function insertionTarget(s: CardState, opts: ElementPlacement): string | undefined {
  const target = opts.targetElementId
  if (opts.type !== 'insert_before' || (target !== ELEMENTS.planLive && target !== ELEMENTS.taskBoardLive)
    || !s.deadElements.has(target) || (s.failedReplacements.has(target) && !s.failedAdds.has(target))) return target
  return target === ELEMENTS.planLive && s.confirmedAdds.has(ELEMENTS.taskBoardLive)
    ? ELEMENTS.taskBoardLive : ELEMENTS.footer
}

/** A failed POST may already exist remotely. Retry keeps its UUID; only an
 * observed ambiguous attempt followed by Duplicate ID or a repeat rejection
 * authorizes a PUT. Repeat evidence is local to this request; an unsolicited
 * duplicate remains a real validation failure. */
async function insertOrReconcile(elementId: string | undefined, element: object, opts: ElementPlacement, recovery: CardWriteWindow): Promise<void> {
  const s = recovery.card
  const { cardId } = s
  const target = insertionTarget(s, opts)
  recovery.insertionTarget = target
  let uncertain = false
  try {
    await call('POST', `/cards/${cardId}/elements`, {
      type: opts.type ?? 'append',
      ...(target ? { target_element_id: target } : {}),
      elements: JSON.stringify([element]),
      sequence: recovery.nextSeq(),
    }, recovery, error => {
      if (isAmbiguousMutationFailure(error)) {
        uncertain = true
        if (elementId) s.uncertainAdds.add(elementId)
      }
    })
  } catch (error) {
    const failure = error as CardKitRequestError
    const duplicate = elementId && s.uncertainAdds.has(elementId) && isDuplicateElementFailure(failure?.code, failure)
    if (!elementId || !(duplicate || (uncertain && isRepeatedMutationFailure(error)))) throw error
    if (!await recovery.waitForRetry(`cardkit reconcile uncertain add ${cardId} element=${elementId}`, error, MUTATION_CONFIRM_DELAY_MS)) throw error
    recovery.reconcilingAdd = true
  }
}

async function addElementMutation(element: object, opts: ElementPlacement, recovery: CardWriteWindow): Promise<void> {
  const s = recovery.card
  const elementId = (element as { element_id?: string }).element_id
  // A TTL error on the confirmation PUT must resume that PUT after reopening.
  // Replaying the original POST with a new UUID could duplicate the insert.
  if (!recovery.reconcilingAdd) await insertOrReconcile(elementId, element, opts, recovery)
  if (recovery.reconcilingAdd) {
    await callStateMutation('PUT', `/cards/${s.cardId}/elements/${elementId}`, {
      element: JSON.stringify(element),
    }, recovery)
    log('cardkit uncertain insertion reconciled')
  }
  if (!elementId || !s.confirmedAdds.has(elementId)) s.elementCount++
  if (elementId) {
    s.confirmedAdds.add(elementId)
    s.uncertainAdds.delete(elementId)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isStreamingClosed(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false
  const code = (e as any).code
  // 300309 "streaming mode is closed" — TTL already fired before our write.
  // 200850 "card streaming timeout"   — TTL fired exactly during our write.
  // Both mean the streaming session is gone and a reopen will unstick the card.
  // Element insertion also documents 200510 for "Card streaming timeout".
  return code === 300309 || code === 200850
    || (code === 200510 && e instanceof FeishuRequestError && /\bcard streaming timeout\b/i.test(e.apiMessage))
}

/** Reopen streaming_mode on a card that Feishu auto-closed after its
 * 10-minute streaming TTL (no keepalive, no idle reset — the timer
 * starts when streaming is opened and fires regardless of activity).
 * Called from inside the per-card queue's catch path, so it allocates
 * its own sequence and runs inline without re-enqueueing. */
async function reopenStreaming(cardId: string, recovery: CardWriteWindow): Promise<void> {
  await callStateMutation('PATCH', `/cards/${cardId}/settings`, {
    settings: JSON.stringify({ config: { streaming_mode: true } }),
  }, recovery)
}

/** call() 在恢复窗口耗尽后抛出的失败(FINAL 因预算花完,而非永久错)。
 * 外层突发不得重试这类错误:窗口内的 3000/8000/15000 退避已经是完整
 * 的恢复预算,耗尽后再打 200/500 突发只会重复唱空城计(上游 cardkit-retry
 * 断言窗口耗尽后 delays 精确到 deadline 的 4000,不再追加突发)。 */
const recoveryExhaustedErrors = new WeakSet<object>()

function markRecoveryExhausted(error: unknown): void {
  if (typeof error === 'object' && error !== null) recoveryExhaustedErrors.add(error)
}

function isRecoveryExhausted(error: unknown): boolean {
  return typeof error === 'object' && error !== null && recoveryExhaustedErrors.has(error)
}

/** Run `op`, retrying briefly on pure network transport failures. Returns
 * only after success or a non-network error / exhausted retries. Feishu API
 * rejections (FeishuRequestError, incl. the malformed-2xx-ack case that also
 * lacks a numeric code) are never burst-retried here: an ambiguous mutation
 * must keep its frozen UUID and go through the reconciliation path instead
 * (上游 4185808), not resend a fresh body. 分类口径与上游 feishu-retry 对齐:
 * 突发只覆盖已知传输类错误(isTransientFeishuError)与裸 `TypeError: fetch
 * failed`(本地口径,无 cause 的 fetch 失败);编程类 TypeError、调用方取消
 * (AbortError)、证书/配置错误与窗口耗尽失败一律不重试(上游
 * cardkit-retry 的永久错误清单)。 */
async function withNetworkRetry(
  _cardId: string,
  _label: string,
  op: () => Promise<void>,
): Promise<void> {
  let lastErr: unknown = null
  for (let attempt = 0; attempt <= NETWORK_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await op()
      return
    } catch (e) {
      lastErr = e
      const retriable = isNetworkError(e)
        && !(e instanceof FeishuRequestError)
        && !isRecoveryExhausted(e)
        && (isTransientFeishuError(e)
          || (e instanceof TypeError && /fetch failed/i.test(e.message)))
      if (!retriable || attempt === NETWORK_RETRY_DELAYS_MS.length) throw e
      const delay = NETWORK_RETRY_DELAYS_MS[attempt] ?? 0
      logError('cardkit.network.retry', e)
      if (delay > 0) await sleep(delay)
    }
  }
  throw lastErr
}

/** Run `op` inside the per-card queue. Network transport failures get a short
 * bounded retry burst first (NETWORK_RETRY_DELAYS_MS). On a streaming timeout,
 * reopen streaming inline and retry `op` exactly once. Anything else — other
 * failure, reopen failure, retry failure — is logged and reported through
 * callbacks, matching the fire-and-forget contract at the call sites.
 *
 * `silent` true skips the card-level onFailure entirely (footer ticks /
 * deletes); 'non-capacity' elevates only confirmed capacity failures
 * (running placeholders keep automatic pagination while real results still
 * report). Per-call onFailure fires either way so callers can observe the
 * miss. 失败统一出口:card-level handler 先(它同步快照当前段/tool 后再异步
 * 换卡),per-call onFailure 后(addElement 的 deadElements.add + session
 * 段游标 reset)。顺序要紧 —— 换卡的同步快照必须在 reset 把
 * currentAssistant* 清空之前跑。handler 异常各自吞掉记日志,不打断队列链
 * (上游 4185808)。 */
async function withReopenOnStreamingClosed(
  s: CardState,
  label: string,
  op: (recovery: CardWriteWindow) => Promise<void>,
  onFailure?: CardWriteFailureHandler,
  silent: boolean | 'non-capacity' = false,
  meta: Pick<CardWriteFailure, 'elementId' | 'targetElementId'> & {
    contentFingerprint?: string
    op?: 'add_element' | 'replace_element' | 'delete_element' | 'patch_settings'
    fallbackText?: string | (() => string)
  } = {},
): Promise<void> {
  const { cardId } = s
  const recovery = new CardWriteWindow(s)
  const fail = async (error: unknown): Promise<void> => {
    const requestError = typeof error === 'object' && error !== null
      ? error as CardKitRequestError
      : null
    const failure: CardWriteFailure = {
      cardId,
      operation: label,
      elementId: meta.elementId,
      targetElementId: recovery.insertionTarget ?? meta.targetElementId,
      // 上游增量:保留原始 code(含 'ECONNRESET' 等字符串传输码)供诊断;
      // kind 分类走 isNetworkError(error),不依赖这里的 number-only 过滤
      // (上游 cardkit-retry 断言 result.failure.code === 'ECONNRESET')。
      code: requestError?.code,
      httpStatus: requestError?.httpStatus,
      logId: requestError?.logId,
      message: error instanceof Error ? error.message : String(error),
      apiMessage: requestError?.apiMessage,
    }
    if (meta.fallbackText !== undefined) {
      try {
        const text = typeof meta.fallbackText === 'function' ? meta.fallbackText() : meta.fallbackText
        if (text.trim()) failure.fallbackText = text
      } catch {}
    }
    if (isTransientFeishuError(error, { api: 'cardkit' })) failure.transient = true
    // 只有确认的容量类失败(300305/200860 及其 300315 内嵌形态)才填载荷指纹
    // (上游 378f4a4):网络/schema/重复 id 失败带它会吞掉 session 的非容量诊断。
    if (isCardCapacityFailure(failure.code, failure)) {
      failure.capacityFingerprint = attemptedContentFingerprint(
        s, meta.elementId, meta.contentFingerprint,
      )
    }
    // Capacity is immediately handed to the existing pagination mechanism.
    // Other final errors stay in logs until the recovery window expires.
    if (!isCardCapacityFailure(failure.code, failure)
      && !(error instanceof Error && error.name === 'AbortError')) await recovery.waitUntilDeadline()
    // 统一 payload:自身即一份 CardWriteFailure(旧式 (code, failure) 调用方
    // 照常读字段),又带 kind 与 failure 自引用(新式 (code, meta) 调用方)。
    // 必须就地扩充同一个对象(而非 {...failure} 拷贝),让 card-level、
    // per-call 与 result.failure 引用一致 —— 上游 cardkit-retry 断言
    // failures[0] === result.failure(同上游实现中三处本来就是同一引用)。
    const kind: CardWriteFailureKind = isNetworkError(error) ? 'network' : 'api'
    const payload: CardWriteFailureMeta = Object.assign(failure, { kind, failure })
    try {
      if (!silent || (silent === 'non-capacity' && isCardCapacityFailure(failure.code, failure))) {
        s.onFailure?.(failure.code, payload)
      }
    } catch (error) {
      logError('cardkit failure callback failed', error)
    }
    try {
      onFailure?.(failure.code, payload)
    } catch (error) {
      logError('cardkit write failure callback failed', error)
    }
  }
  try {
    await withNetworkRetry(cardId, label, () => op(recovery))
    return
  } catch (e) {
    if (!isStreamingClosed(e)) {
      logError('cardkit write failed', e, meta.op ? { op: meta.op } : undefined)
      await fail(e)
      return
    }
    log('cardkit streaming reopening')
  }
  try {
    await withNetworkRetry(cardId, `${label} reopenStreaming`, () => reopenStreaming(cardId, recovery))
  } catch (re) {
    logError('cardkit streaming reopen failed', re)
    await fail(re)
    return
  }
  try {
    await withNetworkRetry(cardId, `${label} retry-after-reopen`, () => op(recovery))
  } catch (e2) {
    logError('cardkit write failed after reopen', e2, meta.op ? { op: meta.op } : undefined)
    await fail(e2)
  }
}

function isIdConvertEmptyResult(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as any).code === 200740
}

interface IdConvertOptions {
  retryDelaysMs?: number[]
}

/** Convert a sent interactive message into a card entity. */
export async function convertMessageToCard(
  messageId: string,
  opts: IdConvertOptions = {},
): Promise<string> {
  if (!isFeishuPathId(messageId)) throw new Error('cardkit POST /cards/id_convert: missing message_id or invalid format')
  const recovery = new FeishuRecoveryWindow()
  const delays = opts.retryDelaysMs?.length ? opts.retryDelaysMs : ID_CONVERT_RETRY_DELAYS_MS
  const initial = delays[0] ?? 0
  if (initial > 0) await sleep(Math.min(initial, recovery.remainingMs()))
  for (let i = 1; ; i++) {
    try {
      const data = await call('POST', '/cards/id_convert', { message_id: messageId }, recovery)
      if (!isFeishuPathId(data?.card_id)) {
        throw new Error(`cardkit POST /cards/id_convert: missing card_id`)
      }
      return data.card_id
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') throw e
      if (!isIdConvertEmptyResult(e)) {
        await recovery.waitUntilDeadline()
        throw e
      }
      if (i >= delays.length) {
        // The message may take longer than the initial indexing probes to
        // appear. Continue the same read under the original recovery window.
        if (!await recovery.waitForRetry(`cardkit id_convert ${messageId}`, e)) throw e
        continue
      }
      const delay = Math.max(delays[i] ?? 0, feishuRetryAfterMs(e))
      logDiagnostic('cardkit lookup retry', { attempt: i + 1, retryInMs: delay })
      if (delay >= recovery.remainingMs()) {
        await recovery.waitUntilDeadline()
        throw e
      }
      const retryAt = Date.now() + delay
      while (Date.now() < retryAt) await sleep(retryAt - Date.now())
      if (!recovery.remainingMs()) throw e
    }
  }
}

/** Create a card entity from raw schema-2.0 card JSON. */
export async function createCardEntity(card: object): Promise<string> {
  // cardkit v1 raw fetch 不经 feishu.sendCard/updateCard 的最终边界(01-11),
  // 序列化前挂同款图片中和(上游 4185808 三挂点之一)。
  const safeCard = neutralizeMarkdownImagesInCard(card)
  const recovery = new FeishuRecoveryWindow()
  const data = await call('POST', '/cards', {
    type: 'card_json',
    data: JSON.stringify(safeCard),
  }, recovery)
  if (typeof data?.card_id !== 'string' || !data.card_id) {
    throw new Error(`cardkit POST /cards: missing card_id`)
  }
  return data.card_id
}

/** Wait for all currently queued writes for a card. */
export async function flush(cardId: string): Promise<void> {
  const s = cards.get(cardId)
  if (!s) return
  await s.queue
}

/** Add a new element to the card body or relative to a sibling.
 *
 * `onFailure` fires asynchronously (after promise queue settles) if the
 * element was NOT confirmed after transport retries and any TTL reopen.
 * Use it to invalidate
 * any daemon-side reference to the element you tried to add (e.g. a segment
 * id), so subsequent writes don't keep PUTting content to a phantom element
 * that Feishu will silently reject. Optional running placeholders only notify
 * on capacity errors, preserving automatic pagination. Failed-add state and the
 * per-call callback still run so actual results can recreate missing elements. */
export function addElement(
  cardId: string,
  element: object,
  opts: ElementPlacement = {},
  onFailure?: CardWriteFailureHandler,
  notifyCardFailure: 'all' | 'capacity' = 'all',
): Promise<void> {
  // disposed 判断必须先于 state():否则 dispose 后的迟到写会经 state()
  // 误建全新 bookkeeping(sequence 归零)并对已关流的卡发真实 HTTP。
  if (isDisposed(cardId)) return Promise.resolve()
  const s = state(cardId)
  if (s.closing || s.writeDead) return Promise.resolve()
  const safeElement = neutralizeMarkdownImagesInCard(element)
  const elementId = (safeElement as { element_id?: string }).element_id
  // 失败可恢复(上游 378f4a4):保留原始 placement,后续同 id 的更新才能用
  // 最新内容在原位重建,而不是 PUT 一个远端不存在的幽灵元素。
  const missing = () => {
    if (!elementId) return
    markElementDead(s, elementId)
    s.failedAdds.set(elementId, opts)
  }
  const settle = s.page?.reserve(elementId, safeElement, true)
  if (settle === false) {
    // Keep the original queue position for migration and later tool results.
    // No HTTP request was made, so do not consume a sequence or report an API error.
    s.queue = s.queue.then(missing)
    return s.queue
  }
  const fingerprint = contentFingerprint(safeElement)
  s.queue = s.queue.then(() => withReopenOnStreamingClosed(
    s,
    `addElement`,
    async recovery => {
      if (s.writeDead) {
        settle?.(false)
        return
      }
      const wireElement = capElementForCardTables(s, safeElement, elementId)
      const wireFingerprint = contentFingerprint(wireElement)
      // The mutation confirms the POST or reconciliation before recording
      // either the element count or its latest content (上游 4185808).
      await addElementMutation(wireElement, opts, recovery)
      const landedTables = countTablesInCardElement(wireElement)
      const tableKey = elementId ?? `#${s.transport.sequence}`
      if (landedTables > 0) s.elementTables.set(tableKey, landedTables)
      else s.elementTables.delete(tableKey)
      settle?.(true, Buffer.byteLength(JSON.stringify(wireElement)) + 1, landedTables)
      // 正文指纹只登记真正落地的 body 元素(键=元素 id,不含卡内序号);
      // footer 每秒重写,登记进去「同一内容」就永不稳定(上游 378f4a4)。
      if (elementId !== FOOTER_ELEMENT_ID) s.contentFingerprints.set(elementId ?? `#${s.transport.sequence}`, wireFingerprint)
      // 落地即清 stale dead 标记:同 id 重投成功后,后续 replace/delete
      // 不再被上一次失败的墓碑短路(上游 4185808);失败可恢复标记同步清掉。
      if (elementId) {
        s.deadElements.delete(elementId)
        s.failedAdds.delete(elementId)
        s.failedReplacements.delete(elementId)
      }
      // Real content landed — clear any prior failure-rotate streak.
      s.onSuccess?.()
    },
    (code, meta) => {
      // Retain the missing add's placement. A later tool result must create
      // its latest content rather than PUT a phantom ID or be discarded.
      // Add rejected ⇒ this element_id does not exist on Feishu's side.
      // Mark it dead so subsequent replace/delete aimed at it
      // short-circuit instead of spraying 300313/300121, but keep its
      // placement so a later update can rebuild it (上游 378f4a4 三态).
      // Then forward the structured failure: session rotates only a
      // confirmed capacity error; validation/content failures keep the
      // current card (上游 4185808).
      settle?.(false)
      missing()
      onFailure?.(code, meta)
    },
    notifyCardFailure === 'capacity' ? 'non-capacity' : false,
    { elementId, targetElementId: opts.targetElementId, contentFingerprint: fingerprint, op: 'add_element' },
  ))
  return s.queue
}

/** Replace an entire element (used to swap a tool placeholder with its result).
 *
 * `onFailure` fires exactly once if the replace did NOT land — API failure
 * (with the parsed Card Kit code), or a write-dead / dead-element short
 * circuit (no code). 注意与 addElement 的差异:addElement 的 write-dead
 * 短路是静默的,这里短路也回调 —— 终态写(footer 终态、streaming 收尾)
 * 必须可观测,否则调用方无从决定 raw 文本兜底。Default (no callback)
 * preserves the legacy fire-and-forget swallow behavior. */
export function replaceElement(
  cardId: string,
  elementId: string,
  element: object,
  onFailure?: CardWriteFailureHandler,
  opts: ReplaceElementOptions = {},
): Promise<void> {
  if (isDisposed(cardId)) return Promise.resolve()
  const s = state(cardId)
  // Footer ticks must never escalate to card-level rotate. write-dead /
  // dead-element short-circuits still report to per-call onFailure so
  // terminal footer writers can fall back to raw text. notifyCardFailure
  // false 让对账类 probe PUT(duplicate-id reconcile)也不上抬(上游 4185808)。
  // 显式 notifyCardFailure:true(如 replaceElementResult 的失败分类契约)
  // 可对 footer 目标上抬:上游 cardkit-retry 对 replaceElementResult 的
  // footer 写断言 deadline 通知,而 footer 静默特化本是给每秒 tick 的
  // fire-and-forget 调用准备的。
  const elevateCardFailure = opts.notifyCardFailure === true
    || (opts.notifyCardFailure !== false && elementId !== FOOTER_ELEMENT_ID)
  if (s.closing || s.writeDead || isElementDeleted(s, elementId)) {
    onFailure?.()
    return Promise.resolve()
  }
  const safeElement = neutralizeMarkdownImagesInCard(element)
  const bypassInlineRecovery = (err: unknown): boolean => {
    const reqErr = err as CardKitRequestError
    return isStreamingClosed(err)
      || isNetworkError(err)
      || isCardCapacityFailure(reqErr?.code, reqErr)
      || (err instanceof Error && err.name === 'AbortError')
  }
  const resolvePlacement = (): ElementPlacement | undefined => {
    if (!opts.reinsertPlacement) return undefined
    return typeof opts.reinsertPlacement === 'function' ? opts.reinsertPlacement() : opts.reinsertPlacement
  }
  // 失败可恢复(上游 378f4a4 三态):记 failedReplacements,同 id 的后续写入
  // 可重试;被显式删除的元素不会被这条误放行(isElementDeleted 仍为真)。
  const rejected = () => {
    markElementDead(s, elementId)
    s.failedReplacements.add(elementId)
  }
  const settle = s.page?.reserve(elementId, safeElement, elevateCardFailure)
  if (settle === false) {
    s.queue = s.queue.then(rejected)
    return s.queue
  }
  const fingerprint = contentFingerprint(safeElement)
  s.queue = s.queue.then(() => withReopenOnStreamingClosed(
    s,
    `replaceElement ${elementId}`,
    async recovery => {
      if (s.writeDead) {
        settle?.(false)
        onFailure?.()
        return
      }
      // 失败过的 add 用最新内容在原 placement 重建(POST),其余走 PUT;
      // 显式删除过的元素到这里短路。
      if (isElementDeleted(s, elementId)) {
        settle?.(false)
        onFailure?.()
        return
      }
      const wireElement = capElementForCardTables(s, safeElement, elementId)
      const wireElementJson = JSON.stringify(wireElement)
      const resolveWireCompact = (): object | null => {
        if (!opts.compactElement) return null
        const raw = typeof opts.compactElement === 'function' ? opts.compactElement() : opts.compactElement
        const compact = capElementForCardTables(s, neutralizeMarkdownImagesInCard(raw), elementId)
        return JSON.stringify(compact) === wireElementJson ? null : compact
      }
      let landedElement = wireElement
      const missing = s.failedAdds.get(elementId)
      if (missing) {
        try {
          await addElementMutation(wireElement, missing, recovery)
        } catch (err) {
          if (bypassInlineRecovery(err)) throw err
          const safeCompact = resolveWireCompact()
          if (!safeCompact) throw err
          try {
            await addElementMutation(safeCompact, missing, recovery)
            landedElement = safeCompact
            const reqErr = err as CardKitRequestError
            logDiagnostic('cardkit replace recovered', {
              op: 'replace_element',
              ...(typeof reqErr?.code === 'number' ? { code: reqErr.code } : {}),
            })
          } catch (e2) {
            if (bypassInlineRecovery(e2)) throw e2
            throw err
          }
        }
      } else {
        try {
          await callStateMutation('PUT', `/cards/${cardId}/elements/${elementId}`, {
            element: wireElementJson,
          }, recovery)
        } catch (err) {
          if (bypassInlineRecovery(err)) throw err
          let activeErr: unknown = err
          let reqErr = activeErr as CardKitRequestError
          let recovered = false
          if (isOpaqueReplaceFailure(reqErr?.code, reqErr)
            && recovery.remainingMs() > OPAQUE_REPLACE_RETRY_DELAY_MS) {
            await sleep(OPAQUE_REPLACE_RETRY_DELAY_MS)
            if (isDisposed(cardId) || s.closing || s.writeDead || isElementDeleted(s, elementId)) {
              settle?.(false)
              onFailure?.()
              return
            }
            try {
              await callStateMutation('PUT', `/cards/${cardId}/elements/${elementId}`, {
                element: wireElementJson,
              }, recovery)
              landedElement = wireElement
              recovered = true
            } catch (retryErr) {
              if (bypassInlineRecovery(retryErr)) throw retryErr
              activeErr = retryErr
              reqErr = retryErr as CardKitRequestError
            }
          }
          if (!recovered) {
            let compactResolved = false
            let cachedCompact: object | null = null
            const getCompact = (): object | null => {
              if (!compactResolved) {
                compactResolved = true
                cachedCompact = resolveWireCompact()
              }
              return cachedCompact
            }
            const reinsert = async (placement: ElementPlacement, allowFull: boolean): Promise<boolean> => {
              if (s.confirmedAdds.delete(elementId)) {
                s.elementCount = Math.max(0, s.elementCount - 1)
              }
              s.failedAdds.set(elementId, placement)
              if (allowFull) {
                try {
                  await addElementMutation(wireElement, placement, recovery)
                  landedElement = wireElement
                  return true
                } catch (addErr) {
                  if (bypassInlineRecovery(addErr)) throw addErr
                }
              }
              const safeCompact = getCompact()
              if (!safeCompact) return false
              try {
                await addElementMutation(safeCompact, placement, recovery)
                landedElement = safeCompact
                return true
              } catch (e2) {
                if (bypassInlineRecovery(e2)) throw e2
                return false
              }
            }
            if (isMissingElementFailure(reqErr?.code, reqErr)) {
              const placement = resolvePlacement()
              if (placement) recovered = await reinsert(placement, true)
            } else {
              const safeCompact = getCompact()
              if (safeCompact) {
                try {
                  await callStateMutation('PUT', `/cards/${cardId}/elements/${elementId}`, {
                    element: JSON.stringify(safeCompact),
                  }, recovery)
                  landedElement = safeCompact
                  recovered = true
                } catch (compactPutErr) {
                  if (bypassInlineRecovery(compactPutErr)) throw compactPutErr
                  activeErr = compactPutErr
                  reqErr = compactPutErr as CardKitRequestError
                  if (isMissingElementFailure(reqErr?.code, reqErr)) {
                    const placement = resolvePlacement()
                    if (placement) recovered = await reinsert(placement, false)
                  }
                }
              }
              if (!recovered && (opts.allowDeleteReinsert || isOpaqueReplaceFailure(reqErr?.code, reqErr))) {
                const placement = resolvePlacement()
                if (placement) {
                  let deletedOrMissing = false
                  try {
                    await call('DELETE', `/cards/${cardId}/elements/${elementId}`, { sequence: recovery.nextSeq() }, recovery)
                    deletedOrMissing = true
                  } catch (delErr) {
                    if (isStreamingClosed(delErr)) throw delErr
                    if (isMissingElementFailure((delErr as CardKitRequestError)?.code, delErr as CardKitRequestError)) {
                      deletedOrMissing = true
                    }
                  }
                  if (deletedOrMissing) {
                    recovered = await reinsert(placement, true)
                  }
                }
              }
            }
          }
          if (!recovered) throw activeErr
          logDiagnostic('cardkit replace recovered', {
            op: 'replace_element',
            ...(typeof reqErr?.code === 'number' ? { code: reqErr.code } : {}),
          })
        }
      }
      const landedTables = countTablesInCardElement(landedElement)
      if (landedTables > 0) s.elementTables.set(elementId, landedTables)
      else s.elementTables.delete(elementId)
      settle?.(true, Buffer.byteLength(JSON.stringify(landedElement)) + 1, landedTables)
      s.deadElements.delete(elementId)
      s.failedAdds.delete(elementId)
      s.uncertainAdds.delete(elementId)
      s.failedReplacements.delete(elementId)
      if (elementId !== FOOTER_ELEMENT_ID) s.contentFingerprints.set(elementId, contentFingerprint(landedElement))
    },
    (code, meta) => {
      // 工具已完成不代表结果已写入。确认失败一律标 dead + failedReplacements
      // (上游 378f4a4 三态):换卡时把最新结果搬到新卡,同时允许同 id 重试;
      // footer tick 与隔离 PUT(notifyCardFailure:false,公式增强)保留原元素
      // 可写,raw LaTeX 继续可见(上游 9493684 判定拆分)。
      settle?.(false)
      if (elevateCardFailure) rejected()
      onFailure?.(code, meta)
    },
    !elevateCardFailure,
    { elementId, contentFingerprint: fingerprint, op: 'replace_element', fallbackText: opts.fallbackText },
  ))
  return s.queue
}

/** Checked variants for callers that must know whether the write actually
 * landed. Resolves false on: card disposed, card write-dead, element dead,
 * or the API call failing after retries. Never throws. (上游 4185808 压缩
 * 面板完成事务与 duplicate-id 对账依赖这组返回值。) */
export async function replaceElementChecked(
  cardId: string,
  elementId: string,
  element: object,
  opts: ReplaceElementOptions & { onFailure?: (failure: CardWriteFailure) => void } = {},
): Promise<boolean> {
  if (isDisposed(cardId)) return false
  const s = state(cardId)
  // 三态(上游 378f4a4):只有显式删除/永久失效才短路;失败可恢复的元素
  // 仍走真实写入,由返回值反映最新成功态。
  if (s.closing || s.writeDead || isElementDeleted(s, elementId)) return false
  let failed = false
  const { onFailure, ...replaceOpts } = opts
  await replaceElement(
    cardId,
    elementId,
    element,
    (_code, meta) => { failed = true; if (meta?.failure) onFailure?.(meta.failure) },
    // 透传而非归一成 true:缺省 undefined 交 replaceElement 决定(footer
    // 默认静默),显式 false/true 原样透传。归一会把 footer 显式上抬的
    // 特化覆盖掉(replaceElementResult 走的就是显式 true 通道)。
    replaceOpts,
  )
  return !failed && !s.writeDead && !s.deadElements.has(elementId)
}

/** Preserve failure classification for callers that rotate only on capacity. */
export async function replaceElementResult(cardId: string, elementId: string, element: object): Promise<CardWriteResult> {
  if (isDisposed(cardId)) return { landed: false }
  const s = state(cardId)
  if (s.closing || s.writeDead) return { landed: false }
  let failure: CardWriteFailure | undefined
  // 失败分类契约(上游增量):调用方以返回值判定轮转,失败必须在 deadline
  // 经 card-level 通道可观测 —— 显式 notifyCardFailure:true,footer 目标
  // 也不例外(上游 cardkit-retry 断言 replaceElementResult 的 footer 失败
  // 在 60000ms 通知且带回 code/logId/message)。
  await replaceElement(cardId, elementId, element,
    (_code, meta) => { failure = meta?.failure },
    { notifyCardFailure: true })
  return { landed: !failure && !s.writeDead && !s.deadElements.has(elementId), ...(failure ? { failure } : {}) }
}

export async function addElementChecked(
  cardId: string,
  element: object,
  opts: { type?: 'append' | 'insert_before' | 'insert_after'; targetElementId?: string; onFailure?: (failure: CardWriteFailure) => void } = {},
): Promise<boolean> {
  const result = await addElementResult(cardId, element, opts)
  if (result.failure) opts.onFailure?.(result.failure)
  return result.landed
}

export async function addElementResult(
  cardId: string,
  element: object,
  opts: ElementPlacement = {},
): Promise<CardWriteResult> {
  if (isDisposed(cardId)) return { landed: false }
  const s = state(cardId)
  if (s.closing || s.writeDead) return { landed: false }
  const elementId = (element as { element_id?: string }).element_id
  let failure: CardWriteFailure | undefined
  await addElement(cardId, element, opts, (_code, meta) => { failure = meta?.failure })
  return {
    // 失败可恢复的元素不算永久 false:真实结果由 failure / 三态决定
    // (上游 378f4a4)。
    landed: !failure && !s.writeDead && !(elementId && s.deadElements.has(elementId)),
    ...(failure ? { failure } : {}),
  }
}

/** Delete an element by id. */
export function deleteElement(
  cardId: string,
  elementId: string,
  onFailure?: CardWriteFailureHandler,
): Promise<void> {
  if (isDisposed(cardId)) return Promise.resolve()
  const s = state(cardId)
  if (s.closing || s.writeDead) return Promise.resolve()
  s.queue = s.queue.then(() => withReopenOnStreamingClosed(
    s,
    `deleteElement ${elementId}`,
    async recovery => {
      if (s.writeDead || isElementDeleted(s, elementId)) return
      // 插入被明确拒绝、远端从未创建过的元素没有可删的对象：只在本地记为已删除。发 DELETE 必然失败并占住本卡队列
      // 整个恢复窗口，保留 failedAdds 又会让之后的更新把它重新插入。结果未知的插入（uncertainAdds）可能已落地，照常删除。
      const uncounted = s.failedAdds.has(elementId) && !s.confirmedAdds.has(elementId)
      if (uncounted && !s.uncertainAdds.has(elementId)) {
        s.page?.remove(elementId)
        s.elementTables.delete(elementId)
        s.failedAdds.delete(elementId)
        s.failedReplacements.delete(elementId)
        s.contentFingerprints.delete(elementId)
        markElementDead(s, elementId)
        return
      }
      await call('DELETE', `/cards/${cardId}/elements/${elementId}`, {
        sequence: recovery.nextSeq(),
      }, recovery)
      if (!uncounted) s.elementCount = Math.max(0, s.elementCount - 1)
      // 删除 = 与指纹/失败标记彻底脱钩:迟到的 replace/add 不得复活该元素
      // (上游 378f4a4)。
      s.page?.remove(elementId)
      s.elementTables.delete(elementId)
      s.contentFingerprints.delete(elementId)
      s.failedAdds.delete(elementId)
      s.uncertainAdds.delete(elementId)
      s.confirmedAdds.delete(elementId)
      s.failedReplacements.delete(elementId)
      markElementDead(s, elementId)
    },
    (_code, meta) => onFailure?.(_code, meta),
    true,
    { elementId, op: 'delete_element' },
  ))
  return s.queue
}

export async function deleteElementChecked(
  cardId: string,
  elementId: string,
  onFailure?: (failure: CardWriteFailure) => void,
): Promise<boolean> {
  if (isDisposed(cardId)) return false
  const s = state(cardId)
  if (s.closing || s.writeDead) return false
  let failed = false
  await deleteElement(cardId, elementId, (_code, meta) => {
    failed = true
    if (meta?.failure) onFailure?.(meta.failure)
  })
  return !failed && isElementDeleted(s, elementId)
}

/** Throttled card-summary update. The summary text is what Feishu shows
 * in the chat list as the message preview. We coalesce writes on a
 * SUMMARY_FLUSH_MS window so assistant deltas don't blow up
 * the settings-PATCH endpoint. Whitespace is collapsed and the input
 * is trimmed; empty content is ignored. */
export function patchSummaryThrottled(cardId: string, content: string): void {
  if (isDisposed(cardId) || cards.get(cardId)?.closing || cards.get(cardId)?.writeDead) return
  const trimmed = (content ?? '').replace(/\s+/g, ' ').trim()
  if (!trimmed) return
  let s = summaryStates.get(cardId)
  if (!s) {
    s = { latest: trimmed, lastSent: '', timer: null, inFlight: false }
    summaryStates.set(cardId, s)
  } else {
    if (s.latest === trimmed) return
    s.latest = trimmed
  }
  scheduleSummary(cardId, s)
}

/** Keep one summary request in flight. New deltas replace its pending
 * successor; completion alone must never retry an unchanged failed preview. */
function scheduleSummary(cardId: string, s: SummaryState): void {
  if (s.timer || s.inFlight || s.latest === s.lastSent) return
  s.timer = setTimeout(() => {
    if (summaryStates.get(cardId) !== s) return
    s.timer = null
    if (isDisposed(cardId) || cards.get(cardId)?.closing || cards.get(cardId)?.writeDead) { summaryStates.delete(cardId); return }
    if (s.latest === s.lastSent) return
    const toSend = s.latest
    s.inFlight = true
    // lastSent 只在 PATCH 确认落地后记录:超时/拒绝时保持原值,同 summary 的
    // 下一次「内容变化」投递可以重发,而不是被 latest===lastSent 挡死
    // (上游 ec149d7)。current === s 防 dispose→重开卡窗口里误写新状态。
    void patchSettingsChecked(cardId, { config: { summary: { content: toSend } } })
      .then(landed => {
        const current = summaryStates.get(cardId)
        if (current !== s) return
        s.inFlight = false
        if (landed) s.lastSent = toSend
        if (s.latest !== toSend && !isDisposed(cardId) && !cards.get(cardId)?.closing && !cards.get(cardId)?.writeDead) scheduleSummary(cardId, s)
      })
  }, SUMMARY_FLUSH_MS)
}

/** Cancel any pending throttled summary write. Call before emitting
 * a terminal summary (e.g. "✅ ⏱ 12.3s · 4.2K tokens") so a stale
 * in-flight update can't fire after and clobber the final preview. */
export function cancelSummary(cardId: string): void {
  const s = summaryStates.get(cardId)
  if (!s) return
  if (s.timer) { clearTimeout(s.timer); s.timer = null }
  summaryStates.delete(cardId)
}

/** Patch settings — used to flip streaming_mode off when a turn finishes.
 *
 * `nextSeq` is called inside the queued task (not at enqueue time) to
 * match addElement/replaceElement/deleteElement above. Mixing
 * call-time and execution-time seq allocation interleaves badly: a
 * patchSettings enqueued right after a replaceElement would grab the
 * smaller seq number, but the replaceElement's then-block would grab
 * the larger one when it ran first, so the patchSettings PATCH lands
 * with a stale seq and Feishu rejects 300317 "sequence number compare
 * failed". Keeping all writes on execution-time allocation makes the
 * seq order match the queue order. */
export function patchSettings(
  cardId: string,
  settings: object,
  onFailure?: CardWriteFailureHandler,
): Promise<void> {
  // 本地契约:write-dead / closing 短路必须回调(undefined),让终态写调用方
  // 知道本次 PATCH 没有落地;disposed 无 bookkeeping 可写,静默 false。
  if (!isDisposed(cardId)) {
    const s = cards.get(cardId)
    if (s && (s.closing || s.writeDead)) {
      onFailure?.()
      return Promise.resolve()
    }
  }
  return patchSettingsChecked(cardId, settings, failure => {
    onFailure?.(failure.code, {
      ...failure,
      kind: typeof failure.code === 'number' ? 'api' : 'network',
      failure,
    })
  }).then(() => {})
}

/** Checked settings mutation for terminal/static-card transactions. Unlike
 * the legacy fire-and-forget wrapper, callers can distinguish a landed PATCH
 * from a timeout/rejection and must not dispose bookkeeping on false
 * (上游 ec149d7)。本地适配:保留 elevateCardFailure=false —— settings
 * PATCH(streaming_off / summary)不是容量信号,失败不得进 card-level
 * onFailure 烧换卡额度(2026-07-25/26 网络抖动教训);per-call onFailure
 * 契约照旧。300309/200850 过期流走 reopen+重试(上游同步引入)。 */
export async function patchSettingsChecked(
  cardId: string,
  settings: object,
  onFailure?: (failure: CardWriteFailure) => void,
): Promise<boolean> {
  if (isDisposed(cardId)) return false
  const s = state(cardId)
  if (s.closing || s.writeDead) return false
  let landed = false
  let failed = false
  s.queue = s.queue.then(() => withReopenOnStreamingClosed(
    s,
    'patchSettings',
    async recovery => {
      if (isDisposed(cardId) || s.writeDead) return
      await callStateMutation('PATCH', `/cards/${cardId}/settings`, {
        settings: JSON.stringify(settings),
      }, recovery)
      landed = true
    },
    (_code, meta) => { failed = true; if (meta?.failure) onFailure?.(meta.failure) },
    true,
    { op: 'patch_settings' },
  ))
  await s.queue
  return landed && !failed && !isDisposed(cardId) && !s.writeDead
}

/** Drop in-memory bookkeeping for a finished card. Unregisters the id so
 * late async writers can't re-create state and write to the closed card. */
export async function dispose(cardId: string): Promise<void> {
  const s = cards.get(cardId)
  if (!s) {
    cancelSummary(cardId)
    return
  }
  if (s.closing) {
    await s.queue
    return
  }
  // Close the enqueue gate synchronously. Operations already in s.queue are
  // allowed to finish; later callers observe closing and cannot extend it.
  s.closing = true
  cancelSummary(cardId)
  await s.queue
  if (cards.get(cardId) === s) cards.delete(cardId)
}

/** 终态写入失败的卡先保留状态（失败后仍可补写、诊断），但不能永久驻留：它的 onFailure 闭包还引着轮次与 Session。
 *  到期后照常 dispose（飞书自己的 streaming 也在 10 分钟后关闭）；期间同 id 重新登记的卡不受影响。 */
export const RETAINED_CARD_TTL_MS = 30 * 60_000
export function disposeLater(cardId: string, delayMs = RETAINED_CARD_TTL_MS): void {
  const s = cards.get(cardId)
  if (!s) return
  const timer = setTimeout(() => {
    if (cards.get(cardId) === s) void dispose(cardId).catch(error => logError('cardkit retained card dispose failed', error))
  }, delayMs)
  timer.unref?.()
}
