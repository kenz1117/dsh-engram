import { beforeEach, describe, expect, it } from 'vitest'
// 页签级会话状态仓（B3 0.13.27）：零 React 纯函数，node 测试直导。
// 每条用例做过变异自检（改坏对应逻辑 → 用例变红 → 还原），详见交付报告。
import {
  dropTabState, dropTabStateByPrefix, readTabState, resetTabStateStore, writeTabState,
} from '../src/client/ui/tabStateStore.ts'

describe('tabStateStore（切页签不丢本地状态）', () => {
  beforeEach(() => { resetTabStateStore() })

  it('没存过：返回 initial 的值，且 initial 每次读都重新求值', () => {
    expect(readTabState('records.pages', () => 1)).toBe(1)
    let calls = 0
    readTabState('x', () => { calls += 1; return calls })
    readTabState('x', () => { calls += 1; return calls })
    expect(calls).toBe(2)
  })

  it('写过再读：拿到写入的值，initial 不再求值', () => {
    writeTabState('records.pages', 3)
    let called = false
    expect(readTabState('records.pages', () => { called = true; return 1 })).toBe(3)
    expect(called).toBe(false)
  })

  it('值对象按引用存取（ReadonlySet 等不必可序列化）', () => {
    const selected = new Set(['a', 'b'])
    writeTabState('records.selected', selected)
    expect(readTabState('records.selected', () => new Set<string>())).toBe(selected)
  })

  it('存 undefined 等于没存：读回 initial', () => {
    writeTabState('records.pages', undefined)
    expect(readTabState('records.pages', () => 7)).toBe(7)
  })

  it('dropTabState 只丢指定的键', () => {
    writeTabState('records.pages', 2)
    writeTabState('records.selected', new Set(['a']))
    dropTabState('records.pages')
    expect(readTabState('records.pages', () => 1)).toBe(1)
    expect(readTabState('records.selected', () => new Set<string>()).size).toBe(1)
  })

  it('dropTabStateByPrefix 丢整个前缀下的键并返回个数；相近前缀不受影响', () => {
    writeTabState('records.pages', 2)
    writeTabState('records.selected', new Set(['a']))
    writeTabState('recordsX.foo', 1)
    expect(dropTabStateByPrefix('records.')).toBe(2)
    expect(readTabState('records.pages', () => 1)).toBe(1)
    expect(readTabState('recordsX.foo', () => 0)).toBe(1)
    expect(dropTabStateByPrefix('records.')).toBe(0)
  })

  it('resetTabStateStore 清空全部', () => {
    writeTabState('a', 1)
    writeTabState('b', 2)
    resetTabStateStore()
    expect(readTabState('a', () => 0)).toBe(0)
    expect(readTabState('b', () => 0)).toBe(0)
  })
})
