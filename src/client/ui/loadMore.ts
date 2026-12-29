/**
 * 「加载更多」的纯函数决策（零 React，node 测试直导）：一次请求拉多少条、底部提示区
 * 落在哪一态。记录页不做 offset 追加翻页——追加在两次请求之间有新记忆写入时会重复
 * 或漏条，写操作后的整块重载也会把已加载的页折叠回去；改成「一次请求拉全量前 N 条」
 * 后，页数只是 limit 的倍数，换算规则钉在这里单独测试。
 * @module @kenz1117/dsh-engram/client/ui/loadMore
 */

/** 底部提示区的形态：all = 全部已显示；more = 还有更多可加载；cap = 已到单请求上限。 */
export interface LoadMoreView {
  readonly kind: 'all' | 'more' | 'cap'
  /** kind 为 more / cap 时还没显示的条数；all 恒为 0。 */
  readonly remaining: number
}

/** 请求条数：pageSize × pages 夹在 [1, cap]；pages 非整数 / 非正数（含 NaN）按 1。 */
export function listLimit(pages: number, pageSize: number, cap: number): number {
  const safePages = Number.isInteger(pages) && pages >= 1 ? pages : 1
  return Math.max(1, Math.min(cap, pageSize * safePages))
}

/** 底部提示区决策：shown / total 异常（NaN 或负数）按 all 兜底，不抛错。 */
export function loadMoreView(shown: number, total: number, limit: number, cap: number): LoadMoreView {
  // `x >= 0` 对 NaN 恒为 false：一个判断同时挡住 NaN 与负数。
  if (!(shown >= 0) || !(total >= 0)) return { kind: 'all', remaining: 0 }
  if (shown >= total) return { kind: 'all', remaining: 0 }
  const remaining = total - shown
  // 到了单请求上限仍有剩余：再点也不会有新数据，改提示用筛选或搜索缩小范围。
  if (limit >= cap) return { kind: 'cap', remaining }
  return { kind: 'more', remaining }
}
