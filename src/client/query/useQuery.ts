/**
 * 取数的 React 适配层（0.13.25 请求层地基）：核心在 ./query/core.ts（零 React，可被 node
 * 单测直导），这里只做 useSyncExternalStore 订阅桥接、异常归类与 ProjectResolving 搁置重试。
 * 旧的手写取数点按批迁移到这里；写操作（POST）仍直接走 api()。
 * @module @kenz1117/dsh-engram/client/query/useQuery
 */

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { ApiError, api, getActiveProjectSelector, isProjectResolvingError, isProjectScopedPath, onProjectResolved } from '../rpc.ts'
import { createQueryClient, revisionOf, scopedKeyOf } from './core.ts'
import type { QueryEntry, QueryFailure, QueryLoader } from './core.ts'

export type QueryKind = 'idle' | 'loading' | 'success' | 'empty' | 'error'

export interface QueryOptions<T> {
  /** 变大即强制重取（如面板的 reloadTick）；与路径 tick 取较大者。 */
  readonly rev?: number
  /** 判定空态；缺省永不空。 */
  readonly isEmpty?: (data: T) => boolean
  /** 该 hook 的新鲜度窗口覆盖（缺省用 client 的 10s）。 */
  readonly staleTime?: number
  /** 单次请求自定义加载器（聚合接口在旧后端缺失时回退旧请求等场景），原样透传给核心 ensure。 */
  readonly load?: QueryLoader
  /** key 切换后、新数据到达前先显示上一份数据（翻页 / 换筛选不闪骨架屏）；期间 isPlaceholderData = true。 */
  readonly keepPreviousData?: boolean
}

export interface QueryResult<T> {
  readonly kind: QueryKind
  readonly data: T | undefined
  readonly error: QueryFailure | undefined
  readonly refreshing: boolean
  /** 强制重取（绕过 staleTime）；走核心 force 机制，在途旧请求先 abort，晚到结果不覆盖新结果。 */
  readonly refetch: () => void
  /** 当前显示的是 keepPreviousData 顶上的旧数据（新 key 的请求在途），不是这个 key 自己的数据。 */
  readonly isPlaceholderData: boolean
}

/** 模块级单例核心：全面板共享去重与缓存。fetch 在此把 api() 的结果与异常归类。 */
const client = createQueryClient({
  fetch: async (path: string, signal: AbortSignal) => {
    try {
      return { data: await api<unknown>(path, { signal }) }
    } catch (error) {
      // follow 模式清单还在解析：搁置（不记错误、保持 loading），清单就绪后统一重试。
      if (isProjectResolvingError(error)) return { deferred: true }
      if (error instanceof ApiError) {
        const failure: QueryFailure = { message: error.message, code: error.code ?? `HTTP_${String(error.status ?? 0)}` }
        return error.status === undefined ? { failure } : { failure: { ...failure, status: error.status } }
      }
      return { failure: { message: error instanceof Error ? error.message : String(error), code: 'NETWORK' } }
    }
  },
})

// 清单解析完成（true→false 跳变）：统一重试所有因 ProjectResolving 搁置的取数。
onProjectResolved(() => { client.retryAllDeferred() })

/** path === null 时的稳定空快照（getSnapshot 必须返回稳定引用）。 */
const IDLE: QueryEntry = { key: '', kind: 'loading', data: undefined, error: undefined, refreshing: false, updatedAt: 0 }

/**
 * 订阅一条面板数据：缓存共享 + 去重 + SWR + 超时都在核心（./query/core.ts）。
 * @param path - `/api/engram/` 之后的路径（含 query）；null = 不发请求（kind 'idle'）。
 * @param options - rev / isEmpty / staleTime / load，见 QueryOptions。
 */
export function useQuery<T>(path: string | null, options?: QueryOptions<T>): QueryResult<T> {
  // key 每次渲染重算：选择器由父组件渲染期先行赋值（见 rpc.ts 顶部注释），切工作区即换缓存键，
  // 不会把上一个工作区的数据错显给下一个。
  const key = path === null ? null : scopedKeyOf(path, isProjectScopedPath(path), getActiveProjectSelector())
  const pathRev = path === null ? undefined : revisionOf(path)
  const optionRev = options?.rev
  let rev: number | undefined
  if (pathRev !== undefined && optionRev !== undefined) rev = Math.max(pathRev, optionRev)
  else rev = pathRev ?? optionRev

  // 所有 hook 在任何提前 return 之前调用（scripts/check-hook-order.mjs 门禁）；
  // path === null 时订阅空转、快照走 IDLE，不短路 hook。
  const subscribe = useCallback(
    (listener: () => void) => (key === null ? () => {} : client.subscribe(key, listener)),
    [key],
  )
  const getSnapshot = useCallback((): QueryEntry => (key === null ? IDLE : client.getEntry(key)), [key])
  const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    if (key === null || path === null) return
    const opts: { rev?: number; staleTime?: number; fetch?: QueryLoader } = {}
    if (rev !== undefined) opts.rev = rev
    const staleTime = options?.staleTime
    if (staleTime !== undefined) opts.staleTime = staleTime
    const load = options?.load
    if (load !== undefined) opts.fetch = load
    void client.ensure(key, path, opts)
    // key/path/rev 由契约固定；staleTime/load 是原始值依赖，避免整包 options 每渲染触发。
  }, [key, path, rev, options?.staleTime, options?.load])

  // refetch 绕过 staleTime：走核心 force（在途请求先 abort），不用内部 rev 计数器——
  // 后者会把 seenRev 抬高，使之后真正的 reloadTick（路径 tick）永远小于它而失效。
  const refetch = useCallback(() => {
    if (key === null || path === null) return
    const load = options?.load
    void client.ensure(key, path, load === undefined ? { force: true } : { force: true, fetch: load })
  }, [key, path, options?.load])

  // kind 推导：idle → idle；core loading → loading；core error → error；
  // 有数据且 isEmpty → empty；否则 success（核心 success 但无数据的合成态按 success 透传）。
  let kind: QueryKind
  if (path === null) kind = 'idle'
  else if (entry.kind === 'loading') kind = 'loading'
  else if (entry.kind === 'error') kind = 'error'
  else if (entry.data !== undefined && options?.isEmpty?.(entry.data as T) === true) kind = 'empty'
  else kind = 'success'

  // keepPreviousData：记住最近一份「有数据」的快照（key / kind / data）。key 切换后新键尚无数据时
  // 先拿它顶上（isPlaceholderData = true），新数据到达或失败即让位。快照在 effect 里记录——
  // 渲染期不写 ref；上一次提交的 effect 先于本次渲染运行，读到的就是上一份数据。
  const keep = options?.keepPreviousData === true
  const lastWithData = useRef<{ key: string; kind: QueryKind; data: T } | null>(null)
  useEffect(() => {
    if (!keep || key === null || (kind !== 'success' && kind !== 'empty')) return
    lastWithData.current = { key, kind, data: entry.data as T }
  }, [keep, key, kind, entry.data])
  const previous = keep && kind === 'loading' ? lastWithData.current : null
  if (previous !== null && previous.key !== key) {
    return { kind: previous.kind, data: previous.data, error: undefined, refreshing: true, refetch, isPlaceholderData: true }
  }

  return { kind, data: entry.data as T | undefined, error: entry.error, refreshing: entry.refreshing, refetch, isPlaceholderData: false }
}

/** 全面板共享的失效入口：前缀匹配的 key 标记陈旧，有订阅者的立刻后台重取。 */
export function invalidateQueries(prefix?: string): void {
  client.invalidate(prefix)
}
