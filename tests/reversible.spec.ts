import { describe, expect, it } from 'vitest'
// 可逆批量操作（B3 0.13.27）：零 React 纯函数，node 测试直导。
// 每条用例做过变异自检（改坏对应逻辑 → 用例变红 → 还原），详见交付报告。
import { applyReversible, type MemoryTarget, type ReversibleExec, type ReversibleRoute } from '../src/client/ui/reversible.ts'

const target = (id: string, scope: MemoryTarget['scope'] = 'user'): MemoryTarget => ({ id, scope })

/** 记录调用的假执行器：calls 逐条记下 route 与 target，failIds 里的条目拒绝。 */
function scriptedExec(failIds: readonly string[] = []): {
  readonly exec: ReversibleExec
  readonly calls: { route: ReversibleRoute; target: MemoryTarget }[]
} {
  const calls: { route: ReversibleRoute; target: MemoryTarget }[] = []
  const bad = new Set(failIds)
  return {
    calls,
    exec(route, target) {
      calls.push({ route, target })
      return bad.has(target.id) ? Promise.reject(new Error(`boom ${target.id}`)) : Promise.resolve({ ok: true })
    },
  }
}

describe('applyReversible', () => {
  it('全成功：done 保持输入顺序，failed 为 0，firstError 为 null', async () => {
    const { exec, calls } = scriptedExec()
    const targets = [target('a'), target('b', 'project'), target('c', 'shared')]
    const result = await applyReversible(exec, 'forget', targets)
    expect(result.done).toEqual(targets)
    expect(result.failed).toBe(0)
    expect(result.firstError).toBeNull()
    expect(calls).toHaveLength(3)
  })

  it('部分失败：done 只含成功项且保持顺序，failed 计数，firstError 取输入顺序最靠前的失败', async () => {
    const { exec } = scriptedExec(['b', 'd'])
    const result = await applyReversible(exec, 'forget', [target('a'), target('b'), target('c'), target('d', 'shared')])
    expect(result.done).toEqual([target('a'), target('c')])
    expect(result.failed).toBe(2)
    expect(result.firstError).toBe('boom b')
  })

  it('非 Error 的拒绝按 String(error) 取 message', async () => {
    const exec: ReversibleExec = (_route, target) =>
      target.id === 'num' ? Promise.reject(42) : Promise.reject('plain string')
    const numericFirst = await applyReversible(exec, 'restore', [target('num'), target('text')])
    expect(numericFirst.failed).toBe(2)
    expect(numericFirst.firstError).toBe('42')
    const textFirst = await applyReversible(exec, 'restore', [target('text'), target('num')])
    expect(textFirst.firstError).toBe('plain string')
  })

  it('空输入不调 exec，直接返回空结果', async () => {
    const { exec, calls } = scriptedExec()
    const result = await applyReversible(exec, 'restore', [])
    expect(result).toEqual({ done: [], failed: 0, firstError: null })
    expect(calls).toEqual([])
  })

  it('exec 收到的 route 与 target 逐条一致', async () => {
    const { exec, calls } = scriptedExec(['skip'])
    const targets = [target('a'), target('skip', 'project'), target('c', 'shared')]
    await applyReversible(exec, 'forget', targets)
    expect(calls).toEqual([
      { route: 'forget', target: { id: 'a', scope: 'user' } },
      { route: 'forget', target: { id: 'skip', scope: 'project' } },
      { route: 'forget', target: { id: 'c', scope: 'shared' } },
    ])
  })

  it('靠后的失败先 settle，firstError 仍取输入顺序最靠前的失败', async () => {
    // 输入顺序靠后的 b 立刻失败，靠前的 a 慢一拍才失败：按 settle 顺序取会拿错
    const exec: ReversibleExec = (_route, target) =>
      target.id === 'b'
        ? Promise.reject(new Error('late-input early-settle'))
        : new Promise((_resolve, reject) => { setTimeout(() => { reject(new Error('early-input late-settle')) }, 20) })
    const result = await applyReversible(exec, 'forget', [target('a'), target('b')])
    expect(result.done).toEqual([])
    expect(result.failed).toBe(2)
    expect(result.firstError).toBe('early-input late-settle')
  })
})
