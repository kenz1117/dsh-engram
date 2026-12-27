import { describe, expect, it } from 'vitest'
// 召回页「最近查询」存取（B2 0.13.26）：零 React 纯函数，node 测试用内存假 storage 直导。
// 每条用例做过变异自检（改坏对应逻辑 → 用例变红 → 还原），详见交付报告。
import { clearRecentQueries, loadRecentQueries, pushRecentQuery, type StorageLike } from '../src/client/ui/recallStorage.ts'

/** 内存假 storage：API 面与 localStorage 一致；failGet/failSet/failRemove 让下一次调用抛错。 */
function fakeStorage(initial: Record<string, string> = {}): StorageLike & {
  readonly dump: Record<string, string>
  failGet(): void
  failSet(): void
  failRemove(): void
} {
  const dump = { ...initial }
  let failing = ''
  const guard = (name: string): void => {
    if (failing !== name) return
    failing = ''
    throw new Error(`quota exceeded (${name})`)
  }
  return {
    dump,
    failGet() { failing = 'get' },
    failSet() { failing = 'set' },
    failRemove() { failing = 'remove' },
    getItem(key) { guard('get'); return key in dump ? (dump[key] ?? null) : null },
    setItem(key, value) { guard('set'); dump[key] = value },
    removeItem(key) { guard('remove'); delete dump[key] },
  }
}

/** 存储键：与实现里的常量一致（测试里写死一份，实现悄悄换 key 会被这里抓住）。 */
const KEY = 'dsh-engram.ui.recall.recent'

describe('recallStorage 入列', () => {
  it('新查询去首尾空白后插到最前，存成 JSON 数组', () => {
    const storage = fakeStorage()
    expect(pushRecentQuery('  vector search  ', storage)).toEqual(['vector search'])
    expect(pushRecentQuery('recent project decisions', storage)).toEqual(['recent project decisions', 'vector search'])
    expect(JSON.parse(storage.dump[KEY] as string)).toEqual(['recent project decisions', 'vector search'])
  })

  it('空串与不足 2 个字符的不入列', () => {
    const storage = fakeStorage({ [KEY]: JSON.stringify(['kept query']) })
    expect(pushRecentQuery('   ', storage)).toEqual(['kept query'])
    expect(pushRecentQuery('a', storage)).toEqual(['kept query'])
    expect(pushRecentQuery('', storage)).toEqual(['kept query'])
    expect(Object.keys(storage.dump)).toEqual([KEY])
  })

  it('相同条目（不分大小写）先移除再放到最前', () => {
    const storage = fakeStorage()
    pushRecentQuery('alpha beta', storage)
    pushRecentQuery('gamma ray', storage)
    expect(pushRecentQuery('Alpha Beta', storage)).toEqual(['Alpha Beta', 'gamma ray'])
  })

  it('超过 8 条裁掉最旧的', () => {
    const storage = fakeStorage()
    let list: string[] = []
    for (let i = 1; i <= 10; i += 1) list = pushRecentQuery(`query number ${i}`, storage)
    expect(list).toHaveLength(8)
    expect(list[0]).toBe('query number 10')
    expect(list[7]).toBe('query number 3')
    expect(list).not.toContain('query number 1')
  })
})

describe('recallStorage 清空与清洗', () => {
  it('clearRecentQueries 移除 key，读回为空', () => {
    const storage = fakeStorage()
    pushRecentQuery('some query', storage)
    clearRecentQueries(storage)
    expect(storage.dump[KEY]).toBeUndefined()
    expect(loadRecentQueries(storage)).toEqual([])
  })

  it('非法 JSON 与非数组一律按空处理', () => {
    expect(loadRecentQueries(fakeStorage({ [KEY]: '{not json' }))).toEqual([])
    expect(loadRecentQueries(fakeStorage({ [KEY]: '"just a string"' }))).toEqual([])
    expect(loadRecentQueries(fakeStorage({ [KEY]: '{"a":1}' }))).toEqual([])
    expect(loadRecentQueries(fakeStorage({ [KEY]: 'null' }))).toEqual([])
  })

  it('数组里的非字符串与脏条目清洗掉，合法条目保序', () => {
    const dirty = JSON.stringify(['good query', 42, null, '  ', 'x', ['nested'], 'another good one'])
    expect(loadRecentQueries(fakeStorage({ [KEY]: dirty }))).toEqual(['good query', 'another good one'])
  })

  it('清洗时的大小写重复只留最靠前的一条', () => {
    const dup = JSON.stringify(['Same Query', 'same query'])
    expect(loadRecentQueries(fakeStorage({ [KEY]: dup }))).toEqual(['Same Query'])
  })
})

describe('recallStorage 防御', () => {
  it('storage 抛错不崩：读按空、写静默返回更新后的列表', () => {
    const readBroken = fakeStorage({ [KEY]: JSON.stringify(['kept query']) })
    readBroken.failGet()
    expect(loadRecentQueries(readBroken)).toEqual([])

    const writeBroken = fakeStorage()
    writeBroken.failSet()
    expect(pushRecentQuery('brave query', writeBroken)).toEqual(['brave query'])

    const clearBroken = fakeStorage({ [KEY]: JSON.stringify(['kept query']) })
    clearBroken.failRemove()
    expect(() => clearRecentQueries(clearBroken)).not.toThrow()
  })

  it('缺省 storage 在没有 window 的环境下按空处理，不崩', () => {
    const hadWindow = 'window' in globalThis
    const original = (globalThis as { window?: unknown }).window
    try {
      delete (globalThis as { window?: unknown }).window
      expect(loadRecentQueries()).toEqual([])
      expect(pushRecentQuery('no window query')).toEqual(['no window query'])
      expect(() => clearRecentQueries()).not.toThrow()
    } finally {
      if (hadWindow) (globalThis as { window?: unknown }).window = original
    }
  })
})
