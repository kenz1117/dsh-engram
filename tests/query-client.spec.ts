/**
 * 取数核心（src/client/query/core.ts）的语义测试：契约 1–14 逐条成例。
 * react 在 node 测试环境解析不到，核心零 React 依赖所以这里直导模块；
 * fetch 与时钟都注入假的，超时用 vi.useFakeTimers。
 */
import { describe, expect, it, vi } from 'vitest'
import { cacheKeyOf, createQueryClient, revisionOf, scopedKeyOf } from '../src/client/query/core.ts'
import type { FetchOutcome, QueryLoader } from '../src/client/query/core.ts'

/** 一次假 fetch 调用的记录：结果由测试手工 resolve / reject。 */
interface PendingCall {
  readonly path: string
  readonly signal: AbortSignal
  resolve: (outcome: FetchOutcome) => void
  reject: (cause: unknown) => void
}

/** 假时钟 + 可控 fetch 的测试台：advance 推进时钟，calls 按发起顺序排。 */
function createHarness(options?: { timeoutMs?: number; staleTime?: number; maxEntries?: number }) {
  let clock = 1_000_000
  const calls: PendingCall[] = []
  const fetch: QueryLoader = (path, signal) => new Promise<FetchOutcome>((resolve, reject) => {
    calls.push({ path, signal, resolve, reject })
  })
  const client = createQueryClient({ fetch, now: () => clock, ...options })
  return { client, calls, advance: (ms: number) => { clock += ms }, now: () => clock }
}

/** 放行微任务：runRequest 在 fetch 落定后还要走一个续体才写 entry。 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

describe('query core（请求核心语义 1-4）', () => {
  it('1 去重：同一 key 并发只发一次 fetch，后来者拿到同一个在途 Promise', async () => {
    const { client, calls } = createHarness()
    const first = client.ensure('k', '/k')
    const second = client.ensure('k', '/k')
    expect(calls).toHaveLength(1)
    expect(second).toBe(first)
    calls[0]?.resolve({ data: 7 })
    await Promise.all([first, second])
    expect(client.getEntry('k').data).toBe(7)
  })

  it('2 缓存+SWR：新鲜不发；陈旧后台刷新（refreshing、旧数据保留、kind 不变），成功替换并清 error', async () => {
    const { client, calls, advance } = createHarness({ staleTime: 10_000 })
    let pending = client.ensure('k', '/k')
    calls[0]?.resolve({ data: 'v1' })
    await pending
    expect(client.getEntry('k').data).toBe('v1')
    // 新鲜且无 error：不发请求
    await client.ensure('k', '/k')
    expect(calls).toHaveLength(1)
    // 陈旧：后台刷新——旧数据保留、kind 不变、refreshing true
    advance(10_001)
    pending = client.ensure('k', '/k')
    expect(calls).toHaveLength(2)
    const during = client.getEntry('k')
    expect(during.kind).toBe('success')
    expect(during.data).toBe('v1')
    expect(during.refreshing).toBe(true)
    calls[1]?.resolve({ data: 'v2' })
    await pending
    const after = client.getEntry('k')
    expect(after.data).toBe('v2')
    expect(after.refreshing).toBe(false)
    expect(after.error).toBeUndefined()
    // 又新鲜了：不发
    await client.ensure('k', '/k')
    expect(calls).toHaveLength(2)
  })

  it('3 rev：大于上次所见强制重取（即使新鲜）；小于等于或缺省不强制', async () => {
    const { client, calls } = createHarness({ staleTime: 60_000 })
    let pending = client.ensure('k', '/k', { rev: 5 })
    calls[0]?.resolve({ data: 'v1' })
    await pending
    // 同 rev：不强制；数据新鲜 → 不发
    await client.ensure('k', '/k', { rev: 5 })
    expect(calls).toHaveLength(1)
    // 更大的 rev：强制重取（数据还新鲜也发）
    pending = client.ensure('k', '/k', { rev: 7 })
    expect(calls).toHaveLength(2)
    calls[1]?.resolve({ data: 'v2' })
    await pending
    // 更小的 rev：不强制
    await client.ensure('k', '/k', { rev: 3 })
    expect(calls).toHaveLength(2)
    expect(client.getEntry('k').data).toBe('v2')
    // 缺省 rev：不强制
    await client.ensure('k', '/k')
    expect(calls).toHaveLength(2)
  })

  it('4 tick 归一化：cacheKeyOf 去参数、revisionOf 取数值；tick 变大经 rev 语义强制重取', async () => {
    expect(cacheKeyOf('a?x=1&tick=3')).toBe('a?x=1')
    expect(cacheKeyOf('a?tick=3&x=1')).toBe('a?x=1')
    expect(cacheKeyOf('a?tick=3')).toBe('a')
    expect(cacheKeyOf('stats')).toBe('stats')
    expect(cacheKeyOf('stats?tick=3')).toBe('stats')
    expect(revisionOf('a?x=1&tick=3')).toBe(3)
    expect(revisionOf('a?tick=abc')).toBeUndefined()
    expect(revisionOf('a')).toBeUndefined()
    const { client, calls } = createHarness({ staleTime: 60_000 })
    // 与 useQuery 相同的用法：key = cacheKeyOf(path)，rev = revisionOf(path)
    const rev3 = revisionOf('stats?tick=3')
    expect(rev3).toBe(3)
    let pending = client.ensure(cacheKeyOf('stats?tick=3'), 'stats?tick=3', { rev: rev3 ?? 0 })
    calls[0]?.resolve({ data: 1 })
    await pending
    // tick 3→7：同一缓存键，rev 7 > 3 → 强制重取（数据还新鲜）
    const rev7 = revisionOf('stats?tick=7')
    expect(rev7).toBe(7)
    pending = client.ensure(cacheKeyOf('stats?tick=7'), 'stats?tick=7', { rev: rev7 ?? 0 })
    expect(calls).toHaveLength(2)
    calls[1]?.resolve({ data: 2 })
    await pending
    expect(client.getEntry('stats').data).toBe(2)
  })
})

describe('query core（请求核心语义 5-6：超时与被取代）', () => {
  it('5 超时：timeoutMs 到点判 TIMEOUT 并 abort；之后才到达的结果丢弃', async () => {
    vi.useFakeTimers()
    try {
      const { client, calls } = createHarness({ timeoutMs: 1_000 })
      const pending = client.ensure('k', '/k')
      vi.advanceTimersByTime(1_000)
      const entry = client.getEntry('k')
      expect(entry.kind).toBe('error')
      expect(entry.error?.code).toBe('TIMEOUT')
      expect(entry.data).toBeUndefined()
      expect(calls[0]?.signal.aborted).toBe(true)
      // 迟到的结果：代数不匹配，丢弃
      calls[0]?.resolve({ data: 'late' })
      await flushMicrotasks()
      expect(client.getEntry('k').data).toBeUndefined()
      expect(client.getEntry('k').error?.code).toBe('TIMEOUT')
      await pending
    } finally {
      vi.useRealTimers()
    }
  })

  it('6 被取代：强制重取时 abort 旧 controller；旧请求晚到的结果丢弃', async () => {
    const { client, calls } = createHarness({ staleTime: 60_000 })
    const first = client.ensure('k', '/k', { rev: 1 })
    const second = client.ensure('k', '/k', { rev: 2 })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.signal.aborted).toBe(true)
    expect(calls[1]?.signal.aborted).toBe(false)
    // 旧请求晚到：丢弃（entry 仍无数据）
    calls[0]?.resolve({ data: 'stale' })
    await flushMicrotasks()
    expect(client.getEntry('k').data).toBeUndefined()
    // 新请求落定：写缓存
    calls[1]?.resolve({ data: 'fresh' })
    await second
    await first
    expect(client.getEntry('k').data).toBe('fresh')
  })
})

describe('query core（请求核心语义 7-9：失败、软失败、deferred）', () => {
  it('7 失败：无数据失败 → kind error、error 记录 { message, code, status }；随后成功清 error', async () => {
    const { client, calls } = createHarness()
    let pending = client.ensure('k', '/k')
    calls[0]?.resolve({ failure: { message: 'boom', code: 'E_BOOM', status: 500 } })
    await pending
    const failed = client.getEntry('k')
    expect(failed.kind).toBe('error')
    expect(failed.error).toEqual({ message: 'boom', code: 'E_BOOM', status: 500 })
    expect(failed.data).toBeUndefined()
    expect(failed.updatedAt).toBe(0)
    pending = client.ensure('k', '/k')
    calls[1]?.resolve({ data: 'ok' })
    await pending
    const ok = client.getEntry('k')
    expect(ok.kind).toBe('success')
    expect(ok.error).toBeUndefined()
    expect(ok.data).toBe('ok')
  })

  it('8 软失败：有数据时后台刷新失败 → 数据保留、error 记录、kind 仍 success；新鲜但 error 非空仍重试', async () => {
    const { client, calls } = createHarness({ staleTime: 60_000 })
    let pending = client.ensure('k', '/k')
    calls[0]?.resolve({ data: 'v1' })
    await pending
    // force 重取（数据新鲜也发）：后台刷新失败
    pending = client.ensure('k', '/k', { rev: 9 })
    expect(calls).toHaveLength(2)
    expect(client.getEntry('k').refreshing).toBe(true)
    expect(client.getEntry('k').data).toBe('v1')
    calls[1]?.resolve({ failure: { message: 'refresh boom', code: 'E_R', status: 503 } })
    await pending
    const soft = client.getEntry('k')
    expect(soft.kind).toBe('success')
    expect(soft.data).toBe('v1')
    expect(soft.updatedAt).toBe(1_000_000)
    expect(soft.error).toEqual({ message: 'refresh boom', code: 'E_R', status: 503 })
    // 数据新鲜（时钟未动）但 error 非空 → 不跳过，下次 ensure 重试
    pending = client.ensure('k', '/k')
    expect(calls).toHaveLength(3)
    calls[2]?.resolve({ data: 'v2' })
    await pending
    expect(client.getEntry('k').error).toBeUndefined()
    expect(client.getEntry('k').data).toBe('v2')
  })

  it('9 deferred：不记错误、entry 保持 loading、进 deferred 集合；retryAllDeferred 只重试仍有订阅者的 key 并清空集合', async () => {
    const { client, calls } = createHarness()
    const unsubK = client.subscribe('k', () => {})
    let pending = client.ensure('k', '/k')
    calls[0]?.resolve({ deferred: true })
    await pending
    const entry = client.getEntry('k')
    expect(entry.kind).toBe('loading')
    expect(entry.error).toBeUndefined()
    expect(entry.data).toBeUndefined()
    // 无订阅者的 deferred key：不重试
    pending = client.ensure('orphan', '/orphan')
    calls[1]?.resolve({ deferred: true })
    await pending
    client.retryAllDeferred()
    expect(calls).toHaveLength(3)
    expect(calls[2]?.path).toBe('/k')
    calls[2]?.resolve({ data: 'v1' })
    await flushMicrotasks()
    expect(client.getEntry('k').data).toBe('v1')
    // 集合已清空：再 retry 不再发请求
    client.retryAllDeferred()
    expect(calls).toHaveLength(3)
    unsubK()
  })
})

describe('query core（请求核心语义 10-12：失效、退订、容量）', () => {
  it('10 invalidate：前缀匹配一律标记陈旧（updatedAt=0、数据保留）；有订阅者立刻重取，无订阅者等下次 ensure', async () => {
    const { client, calls } = createHarness({ staleTime: 60_000 })
    const unsubA = client.subscribe('a', () => {})
    let pending = client.ensure('a', '/a')
    calls[0]?.resolve({ data: 'a1' })
    await pending
    pending = client.ensure('ab', '/ab')
    calls[1]?.resolve({ data: 'ab1' })
    await pending
    client.invalidate('a')
    // a 有订阅者：立刻后台重取
    expect(calls).toHaveLength(3)
    expect(calls[2]?.path).toBe('/a')
    const aDuring = client.getEntry('a')
    expect(aDuring.updatedAt).toBe(0)
    expect(aDuring.data).toBe('a1')
    expect(aDuring.refreshing).toBe(true)
    calls[2]?.resolve({ data: 'a2' })
    await flushMicrotasks()
    expect(client.getEntry('a').data).toBe('a2')
    // ab 无订阅者：只标陈旧不立刻发；下次 ensure 才发
    expect(client.getEntry('ab').updatedAt).toBe(0)
    expect(client.getEntry('ab').data).toBe('ab1')
    expect(calls).toHaveLength(3)
    const pendingAb = client.ensure('ab', '/ab')
    expect(calls).toHaveLength(4)
    calls[3]?.resolve({ data: 'ab2' })
    await pendingAb
    unsubA()
  })

  it('10 invalidate 对在途请求先 abort；被 abort 的旧结果晚到不覆盖', async () => {
    const { client, calls } = createHarness()
    const unsub = client.subscribe('k', () => {})
    const first = client.ensure('k', '/k')
    client.invalidate()
    expect(calls).toHaveLength(2)
    expect(calls[0]?.signal.aborted).toBe(true)
    calls[0]?.resolve({ data: 'old' })
    await flushMicrotasks()
    expect(client.getEntry('k').data).toBeUndefined()
    calls[1]?.resolve({ data: 'new' })
    await flushMicrotasks()
    expect(client.getEntry('k').data).toBe('new')
    await first
    unsub()
  })

  it('11 退订不取消：最后一个订阅者离开不 abort 在途请求，结果照常写满缓存', async () => {
    const { client, calls } = createHarness()
    const unsub = client.subscribe('k', () => {})
    const pending = client.ensure('k', '/k')
    unsub()
    expect(calls[0]?.signal.aborted).toBe(false)
    calls[0]?.resolve({ data: 'kept' })
    await pending
    const entry = client.getEntry('k')
    expect(entry.kind).toBe('success')
    expect(entry.data).toBe('kept')
  })

  it('12 容量：超过 maxEntries 淘汰无订阅者且 updatedAt 最旧的；有订阅者的不淘汰', async () => {
    const { client, calls, advance } = createHarness({ maxEntries: 2 })
    const unsubB = client.subscribe('b', () => {})
    let pending = client.ensure('a', '/a')
    calls[0]?.resolve({ data: 'a' })
    await pending
    advance(100)
    pending = client.ensure('b', '/b')
    calls[1]?.resolve({ data: 'b' })
    await pending
    advance(100)
    // 第 3 条触发淘汰：无订阅者里 updatedAt 最旧的是 a（b 有订阅者保护；c 在途保护）
    pending = client.ensure('c', '/c')
    calls[2]?.resolve({ data: 'c' })
    await pending
    // 淘汰后回到共享 IDLE_ENTRY（引用与从未取数的 key 相同）
    expect(client.getEntry('a')).toBe(client.getEntry('never-existed'))
    expect(client.getEntry('b').data).toBe('b')
    expect(client.getEntry('c').data).toBe('c')
    unsubB()
  })
})

describe('query core（请求核心语义 13-14：引用稳定与通知、未归类异常）', () => {
  it('13 getEntry 引用稳定；entry 每次变化都通知订阅者；订阅瞬间不触发；IDLE_ENTRY 模块级共享', async () => {
    const { client, calls } = createHarness()
    expect(client.getEntry('k')).toBe(client.getEntry('k'))
    let notifications = 0
    const unsub = client.subscribe('k', () => { notifications += 1 })
    expect(notifications).toBe(0)
    const pending = client.ensure('k', '/k')
    expect(notifications).toBe(1)
    const loadingRef = client.getEntry('k')
    expect(client.getEntry('k')).toBe(loadingRef)
    calls[0]?.resolve({ data: 'v' })
    await pending
    expect(notifications).toBe(2)
    const successRef = client.getEntry('k')
    expect(client.getEntry('k')).toBe(successRef)
    expect(successRef).not.toBe(loadingRef)
    unsub()
    // 另一个 client 的未取数 key 返回同一个模块级共享对象
    const other = createQueryClient({ fetch: async () => ({ data: 1 }) })
    expect(other.getEntry('other-key')).toBe(client.getEntry('another-missing'))
  })

  it('14 fetch 抛出未归类异常（同步抛或 Promise reject）：按 UNKNOWN 失败处理，ensure 正常落定', async () => {
    const boom = new Error('synthetic')
    const rejecting = createQueryClient({ fetch: async () => { throw boom }, now: () => 0 })
    await expect(rejecting.ensure('k', '/k')).resolves.toBeUndefined()
    const entry = rejecting.getEntry('k')
    expect(entry.kind).toBe('error')
    expect(entry.error?.code).toBe('UNKNOWN')
    expect(entry.error?.message).toBe(String(boom))
    const syncThrowing = createQueryClient({ fetch: () => { throw 'plain' }, now: () => 0 })
    await expect(syncThrowing.ensure('k', '/k')).resolves.toBeUndefined()
    expect(syncThrowing.getEntry('k').error?.code).toBe('UNKNOWN')
    expect(syncThrowing.getEntry('k').error?.message).toBe('plain')
  })
})

describe('scopedKeyOf（缓存键并入项目选择器）', () => {
  it('project 作用域且选择器非空：追加 __project 段；不同选择器得到不同键；特殊字符转义', () => {
    expect(scopedKeyOf('stats?scope=project', true, 'db-1')).toBe('stats?scope=project&__project=db-1')
    expect(scopedKeyOf('stats?scope=project', true, 'db-2')).not.toBe(scopedKeyOf('stats?scope=project', true, 'db-1'))
    expect(scopedKeyOf('update', true, 'db-1')).toBe('update?__project=db-1')
    expect(scopedKeyOf('stats?scope=project', true, 'a b')).toBe('stats?scope=project&__project=a%20b')
  })

  it('selector 为 null/空或 scoped=false：原样返回；tick 仍被归一化', () => {
    expect(scopedKeyOf('stats?scope=project', true, null)).toBe('stats?scope=project')
    expect(scopedKeyOf('stats?scope=project', true, '')).toBe('stats?scope=project')
    expect(scopedKeyOf('stats?scope=project', false, 'db-1')).toBe('stats?scope=project')
    expect(scopedKeyOf('stats?scope=project&tick=3', true, 'db-1')).toBe('stats?scope=project&__project=db-1')
  })
})

describe('ensure 的单次自定义 fetch（聚合接口回退旧请求的口子）', () => {
  it('给了 fetch 就用自定义函数发这一次请求，不走 client 级 options.fetch', async () => {
    const { client, calls } = createHarness()
    const customCalls: string[] = []
    const custom: QueryLoader = async (path: string) => {
      customCalls.push(path)
      return { data: 'custom' }
    }
    await client.ensure('k', '/k', { fetch: custom })
    expect(customCalls).toEqual(['/k'])
    expect(calls).toHaveLength(0)
    expect(client.getEntry('k').data).toBe('custom')
    // 已落缓存且新鲜：不带 fetch 的再 ensure 不发任何请求
    await client.ensure('k', '/k')
    expect(calls).toHaveLength(0)
  })

  it('去重不受影响：同 key 并发一次带自定义 fetch、一次不带，仍只发一次', async () => {
    const { client, calls } = createHarness()
    const custom: QueryLoader = (path: string, signal: AbortSignal) => new Promise<FetchOutcome>((resolve, reject) => {
      calls.push({ path, signal, resolve, reject })
    })
    const first = client.ensure('k', '/k', { fetch: custom })
    const second = client.ensure('k', '/k')
    expect(calls).toHaveLength(1)
    expect(second).toBe(first)
    calls[0]?.resolve({ data: 'once' })
    await Promise.all([first, second])
    expect(client.getEntry('k').data).toBe('once')
  })
})

describe('query core（加载器沿用与 deferred 重试）', () => {
  it('invalidate 的后台重取沿用该 key 的加载器：自定义 fetch 不被默认 fetch 顶掉', async () => {
    const { client, calls } = createHarness()
    const customCalls: string[] = []
    const custom: QueryLoader = async (path: string) => {
      customCalls.push(path)
      return { data: 'custom' }
    }
    const unsub = client.subscribe('k', () => {})
    await client.ensure('k', '/k', { fetch: custom })
    expect(client.getEntry('k').data).toBe('custom')
    client.invalidate()
    expect(customCalls).toEqual(['/k', '/k'])
    expect(calls).toHaveLength(0)
    unsub()
  })

  it('deferred 的 key 再次 ensure 真的发请求：有旧缓存、后台刷新搁置后 retryAllDeferred 会重试', async () => {
    const { client, calls } = createHarness({ staleTime: 60_000 })
    const unsub = client.subscribe('k', () => {})
    let pending = client.ensure('k', '/k')
    calls[0]?.resolve({ data: 'v1' })
    await pending
    // force 后台刷新被搁置（deferred）：旧数据保留、不记错误
    pending = client.ensure('k', '/k', { rev: 5 })
    calls[1]?.resolve({ deferred: true })
    await pending
    expect(client.getEntry('k').data).toBe('v1')
    expect(client.getEntry('k').error).toBeUndefined()
    // retryAllDeferred：不能因为「数据还新鲜」而跳过——必须真的发请求
    client.retryAllDeferred()
    expect(calls).toHaveLength(3)
    calls[2]?.resolve({ data: 'v2' })
    await flushMicrotasks()
    expect(client.getEntry('k').data).toBe('v2')
    // 集合已清空：再 retry 不再发请求
    client.retryAllDeferred()
    expect(calls).toHaveLength(3)
    unsub()
  })
})

describe('query core（请求核心语义 15：首见不取消在途）', () => {
  it('15a 不带 rev 的订阅者先发起、带 rev 的随后首次挂上 → 并入在途，只发一次（首屏不再多一发）', async () => {
    // 真机场景：详情类子组件（effect 先跑）不带 rev 订阅 overview，面板根部随后带 rev 订阅同一个 key。
    const { client, calls } = createHarness()
    const first = client.ensure('k', '/k')
    const second = client.ensure('k', '/k', { rev: 0 })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.signal.aborted).toBe(false)
    calls[0]?.resolve({ data: 'v' })
    await Promise.all([first, second])
    expect(client.getEntry('k').data).toBe('v')
  })

  it('15b 首见且没有在途请求：即使缓存新鲜也强制重取（首见 = 强制不变）', async () => {
    const { client, calls } = createHarness()
    const warm = client.ensure('k', '/k')
    calls[0]?.resolve({ data: 1 })
    await warm
    const seen = client.ensure('k', '/k', { rev: 0 })
    expect(calls).toHaveLength(2)
    calls[1]?.resolve({ data: 2 })
    await seen
    expect(client.getEntry('k').data).toBe(2)
  })

  it('15c rev 真正增长时仍然取代在途请求（abort 旧的）', async () => {
    const { client, calls } = createHarness()
    const first = client.ensure('k', '/k', { rev: 1 })
    const second = client.ensure('k', '/k', { rev: 2 })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.signal.aborted).toBe(true)
    calls[1]?.resolve({ data: 2 })
    await Promise.all([first, second])
    expect(client.getEntry('k').data).toBe(2)
  })
})
