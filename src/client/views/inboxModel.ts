/**
 * 待办收件箱的行模型（B2 0.13.26 总览改版）：零 React、零 DOM——四行待办（矛盾 /
 * 整理建议 / 失败任务 / 到期复习）的派生规则集中在这里，node 单测直导
 * （tests/inbox-model.spec.ts）。InboxCard 只管渲染，不做判断。
 * @module @kenz1117/dsh-engram/client/views/inboxModel
 */

/** 收件箱的四条输入：计数 null = 未知（加载中 / 该分部取数失败），照样出行显示「…」。 */
export interface InboxInput {
  readonly governanceTotal: number | null
  readonly suggestionCount: number | null
  readonly deadJobs: number | null
  /** 作业队列不可用（后端没有该路由或 jobs.available = false）：失败任务不出行。 */
  readonly jobsUnavailable: boolean
  readonly dueCount: number
}

/** 收件箱的一行：count = null 表示未知（界面显示「…」、按钮禁用）。 */
export interface InboxRow {
  readonly id: 'conflicts' | 'suggestions' | 'jobs' | 'due'
  readonly count: number | null
  readonly tone: 'warn' | 'error' | 'neutral'
}

/**
 * 四行待办，顺序固定：矛盾 → 整理建议 → 失败任务 → 到期复习。
 * 其它三行计数为 0 也照常出行（显示 0 让人知道「这件事没有」）；到期复习是
 * agent 自动处理的队列而不是用户的待办（#61），计数为 0 就不出行、不占地方。
 */
export function deriveInboxRows(input: InboxInput): InboxRow[] {
  const rows: InboxRow[] = [
    { id: 'conflicts', count: input.governanceTotal, tone: 'warn' },
    { id: 'suggestions', count: input.suggestionCount, tone: 'warn' },
  ]
  if (!input.jobsUnavailable) rows.push({ id: 'jobs', count: input.deadJobs, tone: 'error' })
  if (input.dueCount > 0) rows.push({ id: 'due', count: input.dueCount, tone: 'neutral' })
  return rows
}

/**
 * 「需要你处理」的件数：矛盾 + 整理建议 + 失败任务三项里已知计数的和（null 按 0）。
 * 到期复习不计入——它是 agent 自动维护的队列，不需要人操作（#61）。
 */
export function needsYouCount(rows: readonly InboxRow[]): number {
  return rows.reduce((sum, row) => row.id === 'due' ? sum : sum + (row.count ?? 0), 0)
}
