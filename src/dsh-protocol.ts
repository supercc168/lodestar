import type { DshReasoningEffort } from './agent-process'
import type { ConversationLaunch } from './conversation'

/** Lodestar owns this small protocol; DSH's preview APIs stay inside the child. */
/** Offline test fixture snapshot only; production selects latest and checks the protocol version. */
export const DSH_VERSION = '0.2.1-rc.2'
export const DSH_PROTOCOL_VERSION = 1
/** One frame per line. `node:readline` on the other side also breaks lines at U+2028/U+2029,
 * which JSON allows unescaped inside strings. */
export function dshLine(frame: unknown): string {
  return JSON.stringify(frame).replace(/[\u2028\u2029]/g, char => char === '\u2028' ? '\\u2028' : '\\u2029') + '\n'
}
export interface DshModel {
  model: string
  display: string
  efforts: DshReasoningEffort[]
  defaultEffort: DshReasoningEffort
  contextWindow: number | null
  isDefault: boolean
  isCustom?: boolean
}
export interface DshOpenOptions {
  cwd: string
  model: string
  effort: DshReasoningEffort
  launch: ConversationLaunch
  allowDelegation: boolean
  allowUserInput: boolean
  developerInstructions: string
  allowedTools?: string[]
}
export interface DshNotification {
  method: string
  params: any
}
