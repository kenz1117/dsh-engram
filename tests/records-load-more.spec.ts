import { describe, expect, it } from 'vitest'
// 「加载更多」的纯函数决策（B3 0.13.27）：零 React，node 测试直导。
// 每条用例做过变异自检（改坏对应逻辑 → 用例变红 → 还原），详见交付报告。
import { listLimit, loadMoreView } from '../src/client/ui/loadMore.ts'

describe('listLimit：pageSize × pages 夹在 [1, cap]', () => {
  it('常规页数：20 × 3 = 60', () => {
    expect(listLimit(3, 20, 500)).toBe(60)
    expect(listLimit(1, 20, 500)).toBe(20)
  })

  it('越过上限被夹住：20 × 40 = 800 → 500', () => {
    expect(listLimit(40, 20, 500)).toBe(500)
  })

  it('pages 为 0 / 负数 / 小数 / NaN 按 1', () => {
    expect(listLimit(0, 20, 500)).toBe(20)
    expect(listLimit(-2, 20, 500)).toBe(20)
    expect(listLimit(1.5, 20, 500)).toBe(20)
    expect(listLimit(Number.NaN, 20, 500)).toBe(20)
  })

  it('pageSize 异常（0）也至少给 1', () => {
    expect(listLimit(1, 0, 500)).toBe(1)
  })
})

describe('loadMoreView：all / more / cap 三态', () => {
  it('shown ≥ total → all，remaining 归零', () => {
    expect(loadMoreView(60, 60, 60, 500)).toEqual({ kind: 'all', remaining: 0 })
    expect(loadMoreView(61, 60, 60, 500)).toEqual({ kind: 'all', remaining: 0 })
  })

  it('仍有剩余且未到上限 → more，remaining = total − shown', () => {
    expect(loadMoreView(60, 135, 80, 500)).toEqual({ kind: 'more', remaining: 75 })
    expect(loadMoreView(0, 3, 20, 500)).toEqual({ kind: 'more', remaining: 3 })
  })

  it('limit 恰等于上限且仍有剩余 → cap（再点也没有新数据）', () => {
    expect(loadMoreView(500, 620, 500, 500)).toEqual({ kind: 'cap', remaining: 120 })
    expect(loadMoreView(480, 500, 500, 500)).toEqual({ kind: 'cap', remaining: 20 })
  })

  it('total / shown 为 NaN 或负数按 all 兜底，不抛错', () => {
    expect(loadMoreView(60, Number.NaN, 60, 500)).toEqual({ kind: 'all', remaining: 0 })
    expect(loadMoreView(Number.NaN, 60, 60, 500)).toEqual({ kind: 'all', remaining: 0 })
    expect(loadMoreView(-1, 60, 60, 500)).toEqual({ kind: 'all', remaining: 0 })
    expect(loadMoreView(60, -5, 60, 500)).toEqual({ kind: 'all', remaining: 0 })
  })
})
