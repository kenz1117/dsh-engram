/**
 * 整理的统一入口：定时器、面板 / HTTP 路由、engram_consolidate 工具都从这里进（#99）。
 *
 * 此前三处各走各的，或根本没人管：
 * 1. **互斥**——整理占宿主主线程十几秒（#64），两份同时跑不是「快一点」而是双倍卡顿，
 *    还会在同一个库上交错写。锁是进程级的，三个入口拿到的是同一把；进行中再触发直接
 *    回「正在整理」，不排队。
 * 2. **无变更就跳过**——定时器一直有这道闸（schedule.ts），手动入口没有。现在默认也有，
 *    `force: true` 才跳过检查。带种子的合并（candidates）是用户点名要并的那几条，一定跑。
 * 3. **衰减判准同源**——路由此前只传 scope，用的是 runConsolidation 的内置缺省；用户改过
 *    decayAfterDays / decayImportanceBelow 时，手动与定时就不一致。现在调用方传什么就用什么。
 *
 * @module @kenz1117/dsh-engram/consolidation/runner
 */

import type { EmbedderHandle } from '../embedder/interface.ts'
import type { EngramStore } from '../store/interface.ts'
import type { EngramScope } from '../types.ts'
import { changedSinceLastConsolidation } from './schedule.ts'
import { runConsolidation, type ConsolidateOptions, type ConsolidateReport } from './run.ts'

/** 一次整理请求。 */
export interface ConsolidateOnceInput {
  /** 要整理的库；缺省 user（与定时器一致）。 */
  readonly scope?: EngramScope
  /** true = 不看「自上轮整理以来有没有内容变更」，直接跑；缺省 false。 */
  readonly force?: boolean
  /** 只把这些 ids 当合并种子（面板翻新清单的合并建议）；非空时一定跑。 */
  readonly candidates?: readonly string[]
}

/** 调用方提供的环境：开哪个库、用哪个嵌入器、衰减判准是什么。 */
export interface ConsolidateOnceDeps {
  readonly openStore: (scope: EngramScope) => Promise<EngramStore>
  readonly embedder: EmbedderHandle
  /**
   * 闭馆归档的「多少天未访问」；undefined = runConsolidation 的内置缺省（30 天）。
   * 键必填而值可为 undefined：调用方的 deps 里就是 `number | undefined`，
   * exactOptionalPropertyTypes 下不能塞进可选属性。
   */
  readonly decayAfterDays: number | undefined
  /** 闭馆归档的「重要度低于多少」；undefined = 内置缺省（0.3）。 */
  readonly decayImportanceBelow: number | undefined
}

/** 一次整理请求的结果：跑了（带数字）/ 没变更 / 正在整理。 */
export type ConsolidateOnceOutcome =
  | { readonly ran: true; readonly scope: EngramScope; readonly report: ConsolidateReport }
  | { readonly ran: false; readonly scope: EngramScope; readonly reason: 'no-change' }
  | {
    readonly ran: false
    readonly scope: EngramScope
    readonly reason: 'busy'
    /** 正在跑的是哪个库——给「正在整理 user 库」这类提示用。 */
    readonly busyScope: EngramScope
    /** 那一轮已经跑了多少毫秒。 */
    readonly busyForMs: number
  }

/** 正在跑的那一轮（进程内唯一）。检查与赋值之间没有 await，所以是原子的。 */
let running: { readonly scope: EngramScope; readonly startedAt: number } | undefined

/**
 * 此刻有没有一轮整理在进行。
 * @returns 在进行则给出库与已跑时长；否则 undefined。
 */
export function consolidationInProgress(): { readonly scope: EngramScope; readonly busyForMs: number } | undefined {
  return running === undefined ? undefined : { scope: running.scope, busyForMs: Date.now() - running.startedAt }
}

/**
 * 跑一轮整理（或按规则跳过）。
 *
 * 顺序：先拿锁 → 开库 → 没要求 force 且不是种子合并时看有没有变更 → 跑。锁在 finally 里
 * 放掉，开库失败也不会把进程卡在「正在整理」。
 * @param deps - 开库 / 嵌入器 / 衰减判准。
 * @param input - 库、force、种子。
 * @returns 跑了给数字；没变更或正在整理给原因。
 */
export async function consolidateOnce(deps: ConsolidateOnceDeps, input: ConsolidateOnceInput = {}): Promise<ConsolidateOnceOutcome> {
  const scope = input.scope ?? 'user'
  if (running !== undefined) {
    return { ran: false, scope, reason: 'busy', busyScope: running.scope, busyForMs: Date.now() - running.startedAt }
  }
  running = { scope, startedAt: Date.now() }
  try {
    const store = await deps.openStore(scope)
    const seeds = input.candidates !== undefined && input.candidates.length > 0 ? input.candidates : undefined
    if (input.force !== true && seeds === undefined && !await changedSinceLastConsolidation(store)) {
      return { ran: false, scope, reason: 'no-change' }
    }
    const options: ConsolidateOptions = {
      ...(seeds === undefined ? { scope } : { scope, mergeCandidateIds: seeds }),
      ...(deps.decayAfterDays === undefined ? {} : { olderThanDays: deps.decayAfterDays }),
      ...(deps.decayImportanceBelow === undefined ? {} : { importanceBelow: deps.decayImportanceBelow }),
    }
    const report = await runConsolidation(store, deps.embedder, options)
    return { ran: true, scope, report }
  } finally {
    running = undefined
  }
}
