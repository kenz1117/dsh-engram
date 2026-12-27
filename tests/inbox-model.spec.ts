import { describe, expect, it } from 'vitest'
// 行模型零 react 依赖：node 直导。InboxCard 的渲染判断全部押在这两个纯函数上。
import { deriveInboxRows, needsYouCount } from '../src/client/views/inboxModel.ts'
import type { InboxInput } from '../src/client/views/inboxModel.ts'

/** 满库输入：四行都有数、都非零（各用例在此基础上变异）。 */
const FULL: InboxInput = { governanceTotal: 3, suggestionCount: 5, deadJobs: 2, jobsUnavailable: false, dueCount: 7 }

describe('deriveInboxRows（待办收件箱行模型）', () => {
  it('四行顺序固定：矛盾 → 整理建议 → 失败任务 → 到期复习，计数与色调随行', () => {
    const rows = deriveInboxRows(FULL)
    expect(rows.map(row => row.id)).toEqual(['conflicts', 'suggestions', 'jobs', 'due'])
    expect(rows.map(row => row.count)).toEqual([3, 5, 2, 7])
    expect(rows.map(row => row.tone)).toEqual(['warn', 'warn', 'error', 'neutral'])
  })

  it('未知计数（null = 加载中 / 分部失败）照样出行，让界面显示「…」', () => {
    const rows = deriveInboxRows({ governanceTotal: null, suggestionCount: null, deadJobs: null, jobsUnavailable: false, dueCount: 1 })
    expect(rows.map(row => row.id)).toEqual(['conflicts', 'suggestions', 'jobs', 'due'])
    expect(rows.every(row => row.id === 'due' || row.count === null)).toBe(true)
  })

  it('jobsUnavailable 时失败任务不出行，其余三行不受影响', () => {
    const rows = deriveInboxRows({ ...FULL, jobsUnavailable: true })
    expect(rows.map(row => row.id)).toEqual(['conflicts', 'suggestions', 'due'])
    // 不可用时 deadJobs 即使给了数也不出行（界面别处会说「队列未运行」）。
    expect(rows.some(row => row.id === 'jobs')).toBe(false)
  })

  it('到期为 0 不出行；其它三行计数为 0 照常出行（让人知道「这件事没有」）', () => {
    const rows = deriveInboxRows({ governanceTotal: 0, suggestionCount: 0, deadJobs: 0, jobsUnavailable: false, dueCount: 0 })
    expect(rows.map(row => row.id)).toEqual(['conflicts', 'suggestions', 'jobs'])
    expect(rows.every(row => row.count === 0)).toBe(true)
    // 到期非零时出行，且计数字面用输入值。
    expect(deriveInboxRows({ ...FULL, dueCount: 7 }).at(-1)).toMatchObject({ id: 'due', count: 7 })
  })
})

describe('needsYouCount（需要你处理的件数）', () => {
  it('矛盾 + 整理建议 + 失败任务三项已知计数求和；null 按 0，到期复习不计入', () => {
    expect(needsYouCount(deriveInboxRows(FULL))).toBe(10)
    const unknown = deriveInboxRows({ governanceTotal: null, suggestionCount: null, deadJobs: null, jobsUnavailable: false, dueCount: 7 })
    expect(needsYouCount(unknown)).toBe(0)
    const partial = deriveInboxRows({ governanceTotal: 2, suggestionCount: null, deadJobs: 1, jobsUnavailable: false, dueCount: 9 })
    expect(needsYouCount(partial)).toBe(3)
  })
})
