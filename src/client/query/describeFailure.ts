/**
 * 失败码词典（B2 0.13.26）：把取数失败翻成大白话——title 说清出了什么事，hint 说下一步
 * 能做什么，detail 保留服务端原文供诊断（方案 §3.3 I10；500 类错误面板要看见原样错误）。
 * 零 React、零 DOM：node 测试可直接 import。已知码走显式映射表（Record 约束：新增
 * 失败码而忘了写词条 = 编译错误），未知码走通用词条并带原始码。
 * @module @kenz1117/dsh-engram/client/query/describeFailure
 */

import type { EngramKey } from '../locales/index.ts'

/** 与 ui/panel-kit.tsx 的 T 同形（结构性一致，避免为类型引入 ui 依赖）。 */
type Translate = (key: EngramKey, params?: Record<string, unknown>) => string

/** 一条失败的人话描述。 */
export interface FailureText {
  readonly title: string
  readonly hint: string
  /** 服务端原始错误文本（诊断用）；传输层失败是内部英文串，不给用户看 = null。 */
  readonly detail: string | null
}

/** 词典已覆盖的失败码：传输层 3 个 + 服务端 EngramError 码 + 特判的 HTTP 状态。 */
export type KnownFailureCode =
  | 'TIMEOUT'
  | 'NETWORK'
  | 'UNKNOWN'
  | 'BAD_INPUT'
  | 'NOT_FOUND'
  | 'EMPTY_CONTENT'
  | 'EMPTY_ENTITY_NAME'
  | 'JOB_INVALID'
  | 'JOB_NOT_FOUND'
  | 'JOB_OWNER_MISMATCH'
  | 'JOB_NOT_RUNNING'
  | 'JOB_LEASE_EXPIRED'
  | 'JOB_CORRUPT'
  | 'VERSION_CONFLICT'
  | 'VECTOR_TARGET_BAD_NAME'
  | 'EMBEDDER_INVALID_VECTOR'
  | 'EMBEDDER_DIMENSION_MISMATCH'
  | 'EMBEDDER_REMOTE_FAILED'
  | 'EMBEDDER_DOWNLOAD_FAILED'
  | 'EMBEDDER_MODEL_UNRESOLVED'
  | 'SCHEMA_INCOMPATIBLE'
  | 'LLM_EMPTY_OUTPUT'
  | 'LANGUAGE_GUIDE_MISSING'
  | 'DICTIONARY_FILL_TOO_MANY'
  | 'DICTIONARY_FILL_NO_ROUTE'
  | 'DICTIONARY_FILL_EMPTY'
  | 'HTTP_404'
  | 'HTTP_409'
  | 'HTTP_413'

/** 失败码 → 词典键的显式映射（Record 约束：每个码都必须同时有 title 与 hint 词条）。 */
const FAILURE_COPY: Readonly<Record<KnownFailureCode, { readonly title: EngramKey; readonly hint: EngramKey }>> = {
  // 传输层（core.ts / useQuery.ts 产生）：message 是内部英文串，不作为 detail 展示。
  TIMEOUT: { title: 'errTimeoutTitle', hint: 'errTimeoutHint' },
  NETWORK: { title: 'errNetworkTitle', hint: 'errNetworkHint' },
  UNKNOWN: { title: 'errUnexpectedTitle', hint: 'errUnexpectedHint' },
  // 服务端 EngramError 码（src/routes.ts 的 ENGRAM_ERROR_STATUS 与各处 new EngramError）。
  BAD_INPUT: { title: 'errBadInputTitle', hint: 'errBadInputHint' },
  NOT_FOUND: { title: 'errNotFoundTitle', hint: 'errNotFoundHint' },
  EMPTY_CONTENT: { title: 'errEmptyContentTitle', hint: 'errEmptyContentHint' },
  EMPTY_ENTITY_NAME: { title: 'errEmptyEntityNameTitle', hint: 'errEmptyEntityNameHint' },
  JOB_INVALID: { title: 'errJobInvalidTitle', hint: 'errJobInvalidHint' },
  JOB_NOT_FOUND: { title: 'errJobNotFoundTitle', hint: 'errJobNotFoundHint' },
  JOB_OWNER_MISMATCH: { title: 'errJobOwnerMismatchTitle', hint: 'errJobOwnerMismatchHint' },
  JOB_NOT_RUNNING: { title: 'errJobNotRunningTitle', hint: 'errJobNotRunningHint' },
  JOB_LEASE_EXPIRED: { title: 'errJobLeaseExpiredTitle', hint: 'errJobLeaseExpiredHint' },
  JOB_CORRUPT: { title: 'errJobCorruptTitle', hint: 'errJobCorruptHint' },
  VERSION_CONFLICT: { title: 'errVersionConflictTitle', hint: 'errVersionConflictHint' },
  VECTOR_TARGET_BAD_NAME: { title: 'errVectorTargetBadNameTitle', hint: 'errVectorTargetBadNameHint' },
  EMBEDDER_INVALID_VECTOR: { title: 'errEmbedderInvalidVectorTitle', hint: 'errEmbedderInvalidVectorHint' },
  EMBEDDER_DIMENSION_MISMATCH: { title: 'errEmbedderDimensionMismatchTitle', hint: 'errEmbedderDimensionMismatchHint' },
  EMBEDDER_REMOTE_FAILED: { title: 'errEmbedderRemoteFailedTitle', hint: 'errEmbedderRemoteFailedHint' },
  EMBEDDER_DOWNLOAD_FAILED: { title: 'errEmbedderDownloadFailedTitle', hint: 'errEmbedderDownloadFailedHint' },
  EMBEDDER_MODEL_UNRESOLVED: { title: 'errEmbedderModelUnresolvedTitle', hint: 'errEmbedderModelUnresolvedHint' },
  SCHEMA_INCOMPATIBLE: { title: 'errSchemaIncompatibleTitle', hint: 'errSchemaIncompatibleHint' },
  LLM_EMPTY_OUTPUT: { title: 'errLlmEmptyOutputTitle', hint: 'errLlmEmptyOutputHint' },
  LANGUAGE_GUIDE_MISSING: { title: 'errLanguageGuideMissingTitle', hint: 'errLanguageGuideMissingHint' },
  DICTIONARY_FILL_TOO_MANY: { title: 'errDictFillTooManyTitle', hint: 'errDictFillTooManyHint' },
  DICTIONARY_FILL_NO_ROUTE: { title: 'errDictFillNoRouteTitle', hint: 'errDictFillNoRouteHint' },
  DICTIONARY_FILL_EMPTY: { title: 'errDictFillEmptyTitle', hint: 'errDictFillEmptyHint' },
  // 特判的 HTTP 状态：body 没带 code 的兜底码里最常见的三种情形。
  HTTP_404: { title: 'errHttp404Title', hint: 'errHttp404Hint' },
  HTTP_409: { title: 'errHttp409Title', hint: 'errHttp409Hint' },
  HTTP_413: { title: 'errHttp413Title', hint: 'errHttp413Hint' },
}

/** detail = null 的传输层码：message 是固定样式的内部英文串（Timed out after …ms 等），不给人看。
 *  UNKNOWN 不在此列——它是未归类异常的兜底（core.ts），原文是唯一的诊断线索。 */
const TRANSPORT_CODES: ReadonlySet<string> = new Set<KnownFailureCode>(['TIMEOUT', 'NETWORK'])

/**
 * 把一条取数失败翻成人话；failure 为 undefined（没有失败）返回 null。
 * 已知码走显式映射；HTTP_5xx 归「服务端出错」，其余 HTTP_n 归「请求被拒绝」（带状态码），
 * 再剩下的未知码走通用词条（带原始码）。detail：传输层为 null，其余保留服务端原文。
 */
export function describeFailure(
  failure: { readonly code?: string; readonly message: string } | undefined,
  t: Translate,
): FailureText | null {
  if (failure === undefined) return null
  const code = failure.code ?? ''
  const detail = TRANSPORT_CODES.has(code) ? null : failure.message
  const known = Object.hasOwn(FAILURE_COPY, code) ? FAILURE_COPY[code as KnownFailureCode] : undefined
  if (known !== undefined) return { title: t(known.title), hint: t(known.hint), detail }
  // body 没带 code 时的兜底码 HTTP_<状态码>（如代理错误页、旧版后端）。
  const status = /^HTTP_(\d+)$/.exec(code)
  if (status !== null) {
    const n = Number(status[1] ?? 0)
    if (n >= 500) return { title: t('errServerTitle'), hint: t('errServerHint'), detail }
    return { title: t('errRejectedTitle', { status: n }), hint: t('errRejectedHint'), detail }
  }
  return { title: t('errUnknownTitle', { code: code === '' ? 'UNKNOWN' : code }), hint: t('errUnknownHint'), detail }
}

/** 词典覆盖的全部失败码（describe-failure 测试与三语 parity 用例遍历用）。 */
export const KNOWN_FAILURE_CODES = Object.keys(FAILURE_COPY) as readonly KnownFailureCode[]
