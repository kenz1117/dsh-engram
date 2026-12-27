/**
 * 总览聚合加载器（0.13.25 请求层）：GET /api/engram/overview 的客户端出口。
 * 零 React 依赖（react 在 node 测试环境解析不到），loadOverview 满足 QueryLoader，
 * 可直接喂给 useQuery 的 load，也可被 node 单测直导。
 *
 * 版本偏斜兜底：面板 bundle 可先于插件进程更新（DSH 没重启时新面板对着旧后端），
 * overview 路由 404 时回退为原来的六个 GET（并行 allSettled 拼成同一形状）。
 * ProjectResolving（follow 清单还在解析）整体搁置，清单就绪后由请求层统一重试。
 *
 * 面板视图类型（StatsPart / HealthReport / JobsView 等）随之搬来这里导出：
 * loader 不得 import EngramPanel（client 半按 CJS 打包，循环导入是运行时地雷）。
 * @module @kenz1117/dsh-engram/client/overviewLoader
 */

import { ApiError, api, isProjectResolvingError } from './rpc.ts'
import type { FetchOutcome, QueryFailure } from './query/core.ts'
import type { TelemetrySnapshot } from './ui/model.ts'

/** GET stats（overview.stats 分部）的行：单库计数（含房间分布 byKind）。 */
export interface StatsPart {
  readonly scope: 'user' | 'project' | 'shared'
  readonly stats: {
    readonly total: number
    readonly active: number
    readonly archived: number
    readonly forgotten: number
    readonly redacted: number
    readonly signalRatio: number
    /** 各房间（kind）条目数；stats 路由的 byKind 字段（房间目录数据源）。 */
    readonly byKind?: Readonly<Record<string, number>>
  }
}

/** 宫殿健康分卡（overview.health 分部）：5 维 0-100 + 总分 + 每维度进度条。 */
export interface HealthReport {
  readonly overall: number
  readonly parts: ReadonlyArray<{
    readonly scope: string
    readonly score: number
    readonly signal: number
    readonly activeRatio: number
    readonly edgeCount: number
    readonly redacted: number
    readonly archivedRatio: number
  }>
  readonly evaluatedAt: number
}

/** Durable jobs 的只读投影；payload 不进面板，避免把实现细节/大对象拖进 UI。 */
export interface JobSummaryView {
  readonly id: string
  readonly kind: string
  readonly status: 'queued' | 'running' | 'done' | 'dead'
  readonly attempts: number
  readonly maxAttempts: number
  readonly lastError: string | null
}

export interface JobsView {
  readonly available: boolean
  readonly summary: { readonly total: number; readonly queued: number; readonly running: number; readonly done: number; readonly dead: number }
  readonly items: readonly JobSummaryView[]
}

/** 治理待办只取计数；完整双侧队列仍在治理工作面展示。 */
export interface GovernanceSummaryView {
  readonly items: readonly unknown[]
  readonly total: number
}

/** profile-block 路由的响应体（block 为 null = 该 scope 尚未创建 curated block）。 */
export interface ProfileBlockView {
  scope: string
  block: { content: string; version: number; updatedAt: number } | null
  versions: readonly { version: number; content: string; source: string; at: number }[]
}

/** overview 聚合响应的单个分部：与服务端 OverviewPart 同形（routes.ts）。 */
export type OverviewPart<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: string; readonly code?: string }

/** GET overview 的响应：scope + 六分部，任一分部失败不拖倒其余。 */
export interface OverviewView {
  readonly scope: string
  readonly parts: {
    readonly stats: OverviewPart<{ parts: StatsPart[] }>
    readonly telemetry: OverviewPart<TelemetrySnapshot>
    readonly health: OverviewPart<HealthReport>
    readonly jobs: OverviewPart<JobsView>
    readonly governance: OverviewPart<GovernanceSummaryView>
    readonly profileBlock: OverviewPart<ProfileBlockView>
  }
}

/**
 * 后端尚未提供该路由（插件进程比客户端旧）：这是版本偏斜，不是数据错误。
 * 面板要如实说「不可用」，而不是把 unknown route 当成故障甩给人看。
 */
export function isMissingRoute(reason: unknown): boolean {
  const message = reason instanceof Error ? reason.message : String(reason)
  return message.includes('unknown route') || message.includes('HTTP 404')
}

/** scope 从 path 的 query 解析；缺席/空回退 user（与服务端 scopeOf 的缺省一致）。 */
function scopeOfPath(path: string): string {
  const queryStart = path.indexOf('?')
  const raw = queryStart === -1 ? null : new URLSearchParams(path.slice(queryStart + 1)).get('scope')
  return raw === null || raw === '' ? 'user' : raw
}

/**
 * 原始异常 → QueryFailure：ApiError 带 status 与 body.code（缺省回退 HTTP_<status>），
 * 其余按 NETWORK。useQuery.ts 的 fetch 出口有同语义的归类段但未导出——这里写本地
 * 小函数对齐语义，不复制那段的实现，也不为此改 useQuery 的导出面。
 */
function classifyError(error: unknown): QueryFailure {
  if (error instanceof ApiError) {
    const failure: QueryFailure = { message: error.message, code: error.code ?? `HTTP_${String(error.status ?? 0)}` }
    return error.status === undefined ? failure : { ...failure, status: error.status }
  }
  return { message: error instanceof Error ? error.message : String(error), code: 'NETWORK' }
}

/** rejected 的旧请求 → 分部失败视图：ok: false 照实说原因，不把失败伪装成空数据。 */
function failedPart(reason: unknown): OverviewPart<never> {
  const failure = classifyError(reason)
  return { ok: false, error: failure.message, code: failure.code }
}

/**
 * 旧后端没有 overview 路由：并行发面板首屏原来的六个 GET（分部 query 与逐条发时
 * 完全一致；profile-block 与既有调用一样显式注入 project 选择器），allSettled 后
 * 拼成聚合同形。任一 project 作用域请求被 ProjectResolving 拒 → 整体搁置。
 */
async function loadLegacyOverview(scope: string, signal: AbortSignal): Promise<FetchOutcome<OverviewView>> {
  const [stats, telemetry, health, jobs, governance, profileBlock] = await Promise.allSettled([
    api<{ parts: StatsPart[] }>(`stats?scope=${scope}`, { signal }),
    // v0.8.6+ 取 26 周(182 天)窗口给活动热力日历,正好填满左宽列
    api<TelemetrySnapshot>(`telemetry?days=182&scope=${scope}`, { signal }),
    api<HealthReport>(`health?scope=${scope}`, { signal }),
    api<JobsView>('jobs?limit=20', { signal }),
    api<GovernanceSummaryView>(`governance?scope=${scope}&limit=50`, { signal }),
    // 合并视图：user 侧照旧、project 侧跟随选择器（api 的 forceProject，与旧调用一致）。
    api<ProfileBlockView>(`profile-block?scope=${scope}`, { signal }, true),
  ])
  for (const settled of [stats, telemetry, health, jobs, governance, profileBlock]) {
    // 清单解析中：project 请求当场被抑制——整体搁置（不记错误），清单就绪后统一重试。
    if (settled.status === 'rejected' && isProjectResolvingError(settled.reason)) return { deferred: true }
  }
  const part = <T,>(settled: PromiseSettledResult<T>): OverviewPart<T> =>
    settled.status === 'fulfilled' ? { ok: true, data: settled.value } : failedPart(settled.reason)
  return {
    data: {
      scope,
      parts: {
        stats: part(stats),
        telemetry: part(telemetry),
        health: part(health),
        jobs: part(jobs),
        governance: part(governance),
        profileBlock: part(profileBlock),
      },
    },
  }
}

/**
 * 总览聚合加载器（QueryLoader）：先试 GET overview；旧后端没有该路由（unknown route /
 * HTTP 404）时回退为原来的六个 GET。ProjectResolving 整体搁置（deferred）；其余
 * ApiError 归类成 failure，非 Api 异常按 NETWORK。scope 从 path 的 query 解析。
 */
export async function loadOverview(path: string, signal: AbortSignal): Promise<FetchOutcome<OverviewView>> {
  let view: OverviewView
  try {
    view = await api<OverviewView>(path, { signal })
  } catch (error) {
    if (isProjectResolvingError(error)) return { deferred: true }
    if (error instanceof ApiError && isMissingRoute(error)) return loadLegacyOverview(scopeOfPath(path), signal)
    return { failure: classifyError(error) }
  }
  return { data: view }
}
