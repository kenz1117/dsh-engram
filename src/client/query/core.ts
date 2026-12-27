/**
 * 面板取数核心（0.13.25 请求层地基）：去重、缓存 + stale-while-revalidate、超时、
 * 请求代数（被取代/超时后晚到的结果丢弃）、deferred 搁置（ProjectResolving）、
 * 失效与容量淘汰。零 React 依赖——react 在 node 测试环境解析不到，核心必须能被
 * 单测直导；React 适配在 ./useQuery.ts，那里也很薄。
 * 客户端按 CJS 闭包工厂打包：本模块不 import 任何 client 文件，避免循环导入。
 * @module @kenz1117/dsh-engram/client/query/core
 */

/** 无数据且在途/未发 = loading；有数据 = success；无数据且失败 = error。 */
export type CoreKind = 'loading' | 'success' | 'error'

/** 归一化后的失败：message 给人看，code 给逻辑分支（TIMEOUT / UNKNOWN / NETWORK / HTTP_502…）。 */
export interface QueryFailure {
  readonly message: string
  readonly code: string
  readonly status?: number
}

/** 单个 key 的快照。不可变：任何变更都换新对象（useSyncExternalStore 靠引用稳定性判变化）。 */
export interface QueryEntry<T = unknown> {
  readonly key: string
  readonly kind: CoreKind
  readonly data: T | undefined
  /** 有数据时的 error = 最近一次后台刷新失败（数据是旧的）。 */
  readonly error: QueryFailure | undefined
  readonly refreshing: boolean
  /** epoch ms；0 = 从未成功。 */
  readonly updatedAt: number
}

/** fetch 的归类结果：data / failure 二选一；deferred = 现在还发不了（保持 loading、不记错误、稍后重试）。 */
export interface FetchOutcome<T = unknown> {
  readonly data?: T
  readonly failure?: QueryFailure
  readonly deferred?: boolean
}

/** 发请求的出口形态：由适配层把原始异常归类成 FetchOutcome，核心不做 instanceof 判断。 */
export type QueryLoader = (path: string, signal: AbortSignal) => Promise<FetchOutcome>

export interface QueryClientOptions {
  /** 真正发请求的出口；单次请求可用 ensure 的 fetch 参数临时替换。 */
  readonly fetch: QueryLoader
  readonly now?: () => number
  readonly timeoutMs?: number
  readonly staleTime?: number
  readonly maxEntries?: number
}

/** ensure 的单次请求覆盖：rev = 单调递增重载信号；force = 绕过 staleTime 强制重取；
 * fetch = 该次请求的临时加载器（聚合接口在旧后端缺失时回退旧请求等场景）；
 * staleTime = 该次新鲜度判定覆盖。 */
export interface EnsureOptions {
  readonly rev?: number
  readonly force?: boolean
  readonly staleTime?: number
  readonly fetch?: QueryLoader
}

export interface QueryClient {
  /** 订阅某 key 的 entry 变化；订阅瞬间不触发；返回退订函数。 */
  subscribe(key: string, listener: () => void): () => void
  /** 不存在的 key 返回模块级共享的 IDLE_ENTRY（kind 'loading'，引用稳定）。 */
  getEntry(key: string): QueryEntry
  ensure(key: string, path: string, opts?: EnsureOptions): Promise<void>
  /** 前缀匹配（缺省 = 全部）的 key 标记陈旧；有订阅者的立刻后台重取（在途的先 abort）。 */
  invalidate(prefix?: string): void
  /** 对 deferred 集合中仍有订阅者的 key 重新 ensure，并清空集合。 */
  retryAllDeferred(): void
}

/** 未取数 key 的共享空快照：引用稳定，getEntry 对不存在的 key 一律返回它。 */
const IDLE_ENTRY: QueryEntry = { key: '', kind: 'loading', data: undefined, error: undefined, refreshing: false, updatedAt: 0 }

/** key 对应的无数据快照（请求已发起、尚未有结果）。 */
function loadingEntry(key: string): QueryEntry {
  return { key, kind: 'loading', data: undefined, error: undefined, refreshing: false, updatedAt: 0 }
}

/** 去掉 query 里的 tick 参数（其余原样保留）：tick 是重载信号，不参与缓存 key。 */
export function cacheKeyOf(path: string): string {
  const queryStart = path.indexOf('?')
  if (queryStart === -1) return path
  const base = path.slice(0, queryStart)
  const kept = path.slice(queryStart + 1).split('&').filter(part => !part.startsWith('tick='))
  return kept.length === 0 ? base : `${base}?${kept.join('&')}`
}

/** query 里 tick 的数值；缺失或非数值 = undefined（调用方把它并入 rev 语义）。 */
export function revisionOf(path: string): number | undefined {
  const queryStart = path.indexOf('?')
  if (queryStart === -1) return undefined
  for (const part of path.slice(queryStart + 1).split('&')) {
    if (!part.startsWith('tick=')) continue
    const raw = part.slice('tick='.length)
    if (raw === '') return undefined
    const value = Number(raw)
    return Number.isFinite(value) ? value : undefined
  }
  return undefined
}

/** 缓存键组装（0.13.25）：tick 归一化之后，project 作用域且选择器非空时追加 __project 段——
 * 选择器是渲染期注入的（不在路径里），不进键就会把上一个工作区的数据错显给下一个。 */
export function scopedKeyOf(path: string, scoped: boolean, selector: string | null): string {
  const key = cacheKeyOf(path)
  if (!scoped || selector === null || selector === '') return key
  return `${key}${key.includes('?') ? '&' : '?'}__project=${encodeURIComponent(selector)}`
}

/** 一次在途请求的全部簿记：controller 给取代/超时用 abort；promise 是去重句柄；
 * timer 是超时哨兵。请求代数不用 id 计数——record.inflight 的对象身份就是代数。 */
interface RequestHandle {
  readonly controller: AbortController
  readonly promise: Promise<void>
  resolve: () => void
  timer: ReturnType<typeof setTimeout> | null
}

/** 每个 key 的请求簿：最近路径与加载器（invalidate / retryAllDeferred 重取时沿用）、
 * 当前快照、见过的最大 rev、在途请求。 */
interface KeyRecord {
  readonly key: string
  path: string
  loader: QueryLoader
  entry: QueryEntry
  seenRev: number | null
  inflight: RequestHandle | null
}

class QueryStore implements QueryClient {
  private readonly doFetch: QueryLoader
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly staleTime: number
  private readonly maxEntries: number
  private readonly records = new Map<string, KeyRecord>()
  /** key → 订阅者。与 records 分离：从未取数的 key 也能订阅（getEntry 回 IDLE_ENTRY）。 */
  private readonly listeners = new Map<string, Set<() => void>>()
  /** deferred key → path：fetch 说「现在发不了」的请求，清单就绪后 retryAllDeferred 统一重试。 */
  private readonly deferred = new Map<string, string>()

  constructor(options: QueryClientOptions) {
    this.doFetch = options.fetch
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.staleTime = options.staleTime ?? 10_000
    this.maxEntries = options.maxEntries ?? 128
  }

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(key, set)
    }
    set.add(listener)
    return () => {
      const current = this.listeners.get(key)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(key)
    }
  }

  getEntry(key: string): QueryEntry {
    return this.records.get(key)?.entry ?? IDLE_ENTRY
  }

  ensure(key: string, path: string, opts?: EnsureOptions): Promise<void> {
    const rev = opts?.rev
    let record = this.records.get(key)
    // force：显式传 force，或 rev 严格大于该 key 上次见过的值。首见（这个 key 还没见过 rev）只在没有
    // 在途请求时才算强制——否则「不带 rev 的订阅者先发起（子组件的 effect 先跑）、带 rev 的随后挂上」
    // 会把同一个在途请求取消再重发（0.13.25 首屏实测多发一个被 abort 的 overview）。
    const force = opts?.force === true || (rev !== undefined && (record === undefined
      || (record.seenRev === null ? record.inflight === null : rev > record.seenRev)))
    const created = record === undefined
    if (record === undefined) {
      record = { key, path, loader: opts?.fetch ?? this.doFetch, entry: IDLE_ENTRY, seenRev: null, inflight: null }
      this.records.set(key, record)
    } else {
      record.path = path
      record.loader = opts?.fetch ?? this.doFetch
    }
    if (rev !== undefined) record.seenRev = record.seenRev === null ? rev : Math.max(record.seenRev, rev)

    // 去重：同 key 并发只发一次，后来的 ensure 拿同一个在途 Promise（force 例外：被取代）。
    if (record.inflight !== null && !force) return record.inflight.promise
    if (record.inflight !== null) this.endRequest(record, record.inflight)
    else if (!force && this.deferred.has(key)) {
      // deferred 的 key 再 ensure：跳过新鲜度直接发——否则有旧缓存时搁置的刷新会悬空。
      this.deferred.delete(key)
    } else if (!force && record.entry.data !== undefined) {
      // 缓存 + SWR：新鲜且没有后台失败 → 不发；陈旧或有软失败 → 后台刷新（旧数据保留）。
      const freshFor = opts?.staleTime ?? this.staleTime
      if (this.now() - record.entry.updatedAt < freshFor && record.entry.error === undefined) return Promise.resolve()
    }
    const pending = this.startRequest(record, path, record.loader)
    if (created) this.evictIfNeeded()
    return pending
  }

  invalidate(prefix?: string): void {
    for (const record of [...this.records.values()]) {
      if (prefix !== undefined && !record.key.startsWith(prefix)) continue
      // 一律标记陈旧（updatedAt = 0），数据照旧可见；有订阅者的立刻后台重取（在途的先 abort）。
      if (record.entry.updatedAt !== 0) this.replaceEntry(record, { ...record.entry, updatedAt: 0 })
      if ((this.listeners.get(record.key)?.size ?? 0) === 0) continue
      if (record.inflight !== null) this.endRequest(record, record.inflight)
      void this.startRequest(record, record.path, record.loader)
    }
  }

  retryAllDeferred(): void {
    const pending = [...this.deferred.entries()]
    for (const [key, path] of pending) {
      const record = this.records.get(key)
      // 仍有订阅者且记录还在 → 重试（显式带上该 key 的加载器；ensure 里会跳过新鲜度直接发）。
      // 否则当场从集合清掉——走完这轮集合清空，「并清空集合」成立，且 deferred 状态
      // 在 ensure 的旁路里才删，保证搁置过的 key 不会命中「数据还新鲜 → 不发」。
      if (record === undefined || (this.listeners.get(key)?.size ?? 0) === 0) {
        this.deferred.delete(key)
        continue
      }
      void this.ensure(key, path, { fetch: record.loader })
    }
  }

  /** 发起一次请求：无数据 → loading（清旧 error）；有数据 → 旧数据保留、只标 refreshing。 */
  private startRequest(record: KeyRecord, path: string, loader: QueryLoader): Promise<void> {
    if (record.entry.data !== undefined) this.replaceEntry(record, { ...record.entry, refreshing: true })
    else this.replaceEntry(record, loadingEntry(record.key))
    const controller = new AbortController()
    let resolve: () => void = () => {}
    const promise = new Promise<void>((res) => { resolve = res })
    const request: RequestHandle = { controller, promise, resolve, timer: null }
    request.timer = setTimeout(() => { this.onTimeout(record, request) }, this.timeoutMs)
    record.inflight = request
    void this.runRequest(record, record.key, path, request, loader)
    return promise
  }

  private async runRequest(record: KeyRecord, key: string, path: string, request: RequestHandle, loader: QueryLoader): Promise<void> {
    let outcome: FetchOutcome
    try {
      outcome = await loader(path, request.controller.signal)
    } catch (error) {
      // 未归类异常：按 UNKNOWN 失败处理，绝不让 rejection 逃逸成 unhandled rejection。
      outcome = { failure: { message: String(error), code: 'UNKNOWN' } }
    }
    // 请求代数：本请求已被取代 / 已超时 / 已随淘汰终止 → 结果丢弃（不依赖 AbortError reason）。
    if (record.inflight !== request) return
    this.settle(record, request, key, path, outcome)
  }

  private settle(record: KeyRecord, request: RequestHandle, key: string, path: string, outcome: FetchOutcome): void {
    if (request.timer !== null) {
      clearTimeout(request.timer)
      request.timer = null
    }
    record.inflight = null
    if (outcome.deferred === true) {
      // 现在还发不了：不记错误；无数据保持 loading，有数据保留旧值；等清单就绪统一重试。
      this.deferred.set(key, path)
      if (record.entry.data !== undefined) this.replaceEntry(record, { ...record.entry, refreshing: false })
    } else if (outcome.failure !== undefined) {
      this.deferred.delete(key)
      this.applyFailure(record, outcome.failure)
    } else {
      this.deferred.delete(key)
      this.applySuccess(record, outcome.data)
    }
    request.resolve()
  }

  private applySuccess(record: KeyRecord, data: unknown): void {
    this.replaceEntry(record, { key: record.key, kind: 'success', data, error: undefined, refreshing: false, updatedAt: this.now() })
  }

  private applyFailure(record: KeyRecord, failure: QueryFailure): void {
    if (record.entry.data !== undefined) {
      // 软失败：数据保留、error 记录、kind 仍 success（数据是旧的）。
      this.replaceEntry(record, { ...record.entry, error: failure, refreshing: false })
    } else {
      this.replaceEntry(record, { key: record.key, kind: 'error', data: undefined, error: failure, refreshing: false, updatedAt: record.entry.updatedAt })
    }
  }

  /** 到点即判失败：code TIMEOUT 并 abort；之后才到达的结果由代数判定丢弃。 */
  private onTimeout(record: KeyRecord, request: RequestHandle): void {
    request.timer = null
    if (record.inflight !== request) return
    this.endRequest(record, request)
    this.applyFailure(record, { message: `Timed out after ${String(this.timeoutMs)}ms`, code: 'TIMEOUT' })
  }

  /** 终止在途请求：清计时器、abort、释放等待者；record.inflight 置空即代数失效。 */
  private endRequest(record: KeyRecord, request: RequestHandle): void {
    if (request.timer !== null) {
      clearTimeout(request.timer)
      request.timer = null
    }
    request.controller.abort()
    if (record.inflight === request) record.inflight = null
    request.resolve()
  }

  /** 变更即换对象；五字段全等则保持原引用（useSyncExternalStore 的稳定性要求）。 */
  private replaceEntry(record: KeyRecord, next: QueryEntry): void {
    const prev = record.entry
    if (prev.key === next.key && prev.kind === next.kind && prev.data === next.data
      && prev.error === next.error && prev.refreshing === next.refreshing && prev.updatedAt === next.updatedAt) return
    record.entry = next
    this.notify(record.key)
  }

  private notify(key: string): void {
    const set = this.listeners.get(key)
    if (set === undefined) return
    for (const listener of [...set]) listener()
  }

  /** 条目数超过 maxEntries：淘汰「无订阅者且 updatedAt 最旧」的；有订阅者或在途的不淘汰。 */
  private evictIfNeeded(): void {
    let excess = this.records.size - this.maxEntries
    if (excess <= 0) return
    const victims = [...this.records.values()]
      .filter(record => record.inflight === null && (this.listeners.get(record.key)?.size ?? 0) === 0)
    victims.sort((a, b) => a.entry.updatedAt - b.entry.updatedAt)
    for (const victim of victims) {
      if (excess <= 0) break
      if (victim.inflight !== null) this.endRequest(victim, victim.inflight)
      this.records.delete(victim.key)
      this.deferred.delete(victim.key)
      excess -= 1
    }
  }
}

/** 组装一个取数核心；fetch 由适配层注入（原始异常在那里归类）。 */
export function createQueryClient(options: QueryClientOptions): QueryClient {
  return new QueryStore(options)
}
