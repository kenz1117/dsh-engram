import { describe, expect, it } from 'vitest'
// 焦点与键盘激活小工具（B3 0.13.27）：对话框焦点陷阱与 SVG 图键盘操作共用，node 测试用假件直导。
// 每条用例做过变异自检（改坏对应逻辑 → 用例变红 → 还原），详见交付报告。
import {
  FOCUSABLE_SELECTOR, isActivationKey, nextTabTarget, type FocusableLike, type FocusRootLike, usableFocusables,
} from '../src/client/ui/focus.ts'

/** 假的可聚焦元素：记录 focus() 调用次数，便于断言「落点是谁」。 */
function fake(overrides: Partial<FocusableLike> = {}): FocusableLike & { focused: number } {
  const node = { focused: 0, ...overrides }
  node.focus = () => { node.focused += 1 }
  return node
}

/** 假的查询根：忽略选择器，直接吐给定候选（选择器本身另有断言）。 */
function root(nodes: readonly FocusableLike[]): FocusRootLike {
  return { querySelectorAll: () => [...nodes] }
}

describe('isActivationKey', () => {
  it('回车 / 空格 / 旧名 Spacebar 算激活；Esc、Tab、方向键、字母不算', () => {
    expect(isActivationKey('Enter')).toBe(true)
    expect(isActivationKey(' ')).toBe(true)
    expect(isActivationKey('Spacebar')).toBe(true)
    for (const key of ['Escape', 'Tab', 'ArrowDown', 'a', 'Shift', '']) expect(isActivationKey(key)).toBe(false)
  })
})

describe('usableFocusables', () => {
  it('空根 / 查询不到东西 → 空数组', () => {
    expect(usableFocusables(null)).toEqual([])
    expect(usableFocusables(undefined)).toEqual([])
    expect(usableFocusables(root([]))).toEqual([])
    expect(usableFocusables({ querySelectorAll: () => null })).toEqual([])
  })

  it('丢掉 disabled 与 offsetParent 为 null 的；SVG（offsetParent 为 undefined）保留；保持文档顺序', () => {
    const a = fake()
    const b = fake({ disabled: true })
    const c = fake({ offsetParent: null })
    const d = fake({ offsetParent: undefined })
    const e = fake({ disabled: false, offsetParent: {} })
    expect(usableFocusables(root([a, b, c, d, e]))).toEqual([a, d, e])
  })

  it('选择器含原生可聚焦元素，且排除 tabindex="-1"', () => {
    expect(FOCUSABLE_SELECTOR).toContain('button')
    expect(FOCUSABLE_SELECTOR).toContain('[tabindex]:not([tabindex="-1"])')
  })
})

describe('nextTabTarget', () => {
  const a = fake()
  const b = fake()
  const c = fake()
  const nodes = [a, b, c]

  it('空列表 → null', () => {
    expect(nextTabTarget([], a, false)).toBeNull()
    expect(nextTabTarget([], a, true)).toBeNull()
  })

  it('正向：a→b→c→a 循环；反向：a→c→b→a', () => {
    expect(nextTabTarget(nodes, a, false)).toBe(b)
    expect(nextTabTarget(nodes, b, false)).toBe(c)
    expect(nextTabTarget(nodes, c, false)).toBe(a)
    expect(nextTabTarget(nodes, a, true)).toBe(c)
    expect(nextTabTarget(nodes, c, true)).toBe(b)
    expect(nextTabTarget(nodes, b, true)).toBe(a)
  })

  it('焦点不在列表里（落在对话框外壳上）：正向去第一个，反向去最后一个', () => {
    expect(nextTabTarget(nodes, fake(), false)).toBe(a)
    expect(nextTabTarget(nodes, {}, true)).toBe(c)
    expect(nextTabTarget(nodes, null, false)).toBe(a)
  })
})
