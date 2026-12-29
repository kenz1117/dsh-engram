/**
 * 可逆批量操作：零 React 小模块，对一批记忆条目逐条执行 forget / restore，
 * 单条失败不阻塞其余（Promise.allSettled）。供 useReversibleOps 的正操作与撤销路径共用。
 * @module @kenz1117/dsh-engram/client/ui/reversible
 */

/** 一条被操作的记忆：id + 所在库（与 POST body 的字段一一对应）。 */
export interface MemoryTarget { readonly id: string; readonly scope: 'user' | 'project' | 'shared' }

/** 互逆的操作方向：forget 的逆是 restore，反之亦然。 */
export type ReversibleRoute = 'forget' | 'restore'

/** 批量结果：done = 成功条目（保持输入顺序）；failed = 失败条数；firstError = 输入顺序最靠前的失败 message。 */
export interface ReversibleResult { readonly done: readonly MemoryTarget[]; readonly failed: number; readonly firstError: string | null }

/** 单条执行器：由调用方注入（正操作与撤销都发 POST，只是路由与方向相反）。 */
export type ReversibleExec = (route: ReversibleRoute, target: MemoryTarget) => Promise<unknown>

/** 错误 → 人话：Error 取 message，其余 String(error)。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 逐条执行：每个 target 调一次 exec；done 保持输入顺序；firstError 取输入顺序最靠前的
 * 失败（allSettled 的结果数组天然按输入排列，不按谁先 settle）。空输入不调 exec。
 */
export async function applyReversible(exec: ReversibleExec, route: ReversibleRoute, targets: readonly MemoryTarget[]): Promise<ReversibleResult> {
  if (targets.length === 0) return { done: [], failed: 0, firstError: null }
  const settled = await Promise.allSettled(targets.map(target => exec(route, target)))
  const done: MemoryTarget[] = []
  let failed = 0
  let firstError: string | null = null
  for (const [i, outcome] of settled.entries()) {
    const target = targets[i]
    if (target === undefined) continue
    if (outcome.status === 'fulfilled') {
      done.push(target)
      continue
    }
    failed += 1
    if (firstError === null) firstError = errorMessage(outcome.reason)
  }
  return { done, failed, firstError }
}

