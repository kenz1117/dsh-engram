/**
 * 总览聚合加载器（src/client/overviewLoader.ts）的行为测试：直导零 React 模块，
 * vi.stubGlobal('fetch') 按 URL 分派假响应。覆盖四条主干：
 * 1 聚合命中只发一个请求；2 旧后端 404 → 回退六个旧请求、分部失败不拖倒其余；
 * 3 回退路径下 ProjectResolving 抑制 → 整体搁置 deferred；4 其他 ApiError 归类 failure 不回退。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setProjectResolving } from '../src/client/rpc.ts'
import { loadOverview } from '../src/client/overviewLoader.ts'

const OK = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** 脱离请求层直调：signal 由本地 controller 给（与 QueryLoader 的调用形一致）。 */
const signal = new AbortController().signal

/** 六分部全成功的 overview 响应体（断言原样透传用）。 */
const OVERVIEW_BODY = {
  scope: 'user',
  parts: {
    stats: { ok: true, data: { parts: [{ scope: 'user', stats: { total: 3, active: 2, archived: 1, forgotten: 0, redacted: 0, signalRatio: 0.6 } }] } },
    telemetry: { ok: true, data: { counts: { writes: 4 }, dailyWrites: [] } },
    health: { ok: true, data: { overall: 82, parts: [], evaluatedAt: 1 } },
    jobs: { ok: true, data: { available: true, summary: { total: 0, queued: 0, running: 0, done: 0, dead: 0 }, items: [] } },
    governance: { ok: true, data: { items: [], total: 0 } },
    profileBlock: { ok: true, data: { scope: 'user', block: null, versions: [] } },
  },
}

/** 旧后端六个路由的假响应：分部 query 与面板首屏逐条发时一致。 */
const LEGACY_BODIES: Readonly<Record<string, unknown>> = {
  '/api/engram/stats?scope=user': { parts: [{ scope: 'user', stats: { total: 3 } }] },
  '/api/engram/telemetry?days=182&scope=user': { counts: { writes: 4 }, dailyWrites: [] },
  '/api/engram/health?scope=user': { overall: 82, parts: [], evaluatedAt: 1 },
  '/api/engram/jobs?limit=20': { available: true, summary: { total: 0, queued: 0, running: 0, done: 0, dead: 0 }, items: [] },
  '/api/engram/governance?scope=user&limit=50': { items: [], total: 0 },
  '/api/engram/profile-block?scope=user': { scope: 'user', block: null, versions: [] },
}

/** 按 URL 精确匹配的假 fetch：路由表之外的请求一律炸出来（测试不许静默错路）。 */
function stubFetchByRoute(routes: Readonly<Record<string, (url: string) => Response | Promise<Response>>>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input)
    const handler = routes[url]
    if (handler === undefined) throw new Error(`unexpected fetch: ${url}`)
    return handler(url)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('loadOverview（总览聚合加载器）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    setProjectResolving(false)
  })

  it('1 聚合命中：原样返回 data，全程只发 1 个请求', async () => {
    const fetchMock = stubFetchByRoute({
      '/api/engram/overview?scope=user': () => OK(OVERVIEW_BODY),
    })
    const outcome = await loadOverview('overview?scope=user', signal)
    expect(outcome.failure).toBeUndefined()
    expect(outcome.deferred).toBeUndefined()
    expect(outcome.data).toEqual(OVERVIEW_BODY)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('2 overview 404 unknown route：回退六个旧请求；单分部失败照实说，不拖倒其余', async () => {
    const fetchMock = stubFetchByRoute({
      '/api/engram/overview?scope=user': () => OK({ error: 'unknown route' }, 404),
      ...Object.fromEntries(Object.entries(LEGACY_BODIES).map(([url, body]) => {
        // governance 当失败样本：500 boom；其余五路照常成功。
        return [url, (): Response => (url.includes('/governance') ? OK({ error: 'boom' }, 500) : OK(body))]
      })),
    })
    const outcome = await loadOverview('overview?scope=user', signal)
    // 回退发出的是原来的六个请求（+1 次 overview 本身）。
    const urls = fetchMock.mock.calls.map(call => String(call[0]))
    expect(urls).toContain('/api/engram/stats?scope=user')
    expect(urls).toContain('/api/engram/telemetry?days=182&scope=user')
    expect(urls).toContain('/api/engram/health?scope=user')
    expect(urls).toContain('/api/engram/jobs?limit=20')
    expect(urls).toContain('/api/engram/governance?scope=user&limit=50')
    expect(urls).toContain('/api/engram/profile-block?scope=user')
    expect(fetchMock).toHaveBeenCalledTimes(7)
    // 拼成聚合同形：六分部齐、失败分部 ok:false 照实说原因、成功分部数据可用。
    const parts = outcome.data?.parts
    expect(parts?.stats).toEqual({ ok: true, data: { parts: [{ scope: 'user', stats: { total: 3 } }] } })
    expect(parts?.telemetry).toEqual({ ok: true, data: { counts: { writes: 4 }, dailyWrites: [] } })
    expect(parts?.health).toEqual({ ok: true, data: { overall: 82, parts: [], evaluatedAt: 1 } })
    expect(parts?.jobs).toEqual({ ok: true, data: { available: true, summary: { total: 0, queued: 0, running: 0, done: 0, dead: 0 }, items: [] } })
    expect(parts?.governance).toMatchObject({ ok: false, error: 'boom' })
    expect(parts?.profileBlock).toEqual({ ok: true, data: { scope: 'user', block: null, versions: [] } })
    expect(outcome.data?.scope).toBe('user')
  })

  it('3 回退路径下 project 作用域请求被 ProjectResolving 抑制：整体搁置 deferred', async () => {
    // 抑制标志在 overview 的假响应里置位：模拟「聚合路由 404（旧后端）之后清单才开始解析」，
    // 于是回退的五个 project 请求（stats/telemetry/health/governance/profile-block）当场被拒。
    const fetchMock = stubFetchByRoute({
      '/api/engram/overview?scope=project': () => {
        setProjectResolving(true)
        return OK({ error: 'unknown route' }, 404)
      },
      '/api/engram/jobs?limit=20': () => OK({ available: true, summary: { total: 0, queued: 0, running: 0, done: 0, dead: 0 }, items: [] }),
    })
    const outcome = await loadOverview('overview?scope=project', signal)
    expect(outcome).toEqual({ deferred: true })
    // 只有 overview 与 jobs（非 project 作用域）到了 fetch：五个 project 请求在 api() 处即被抑制。
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('4 overview 500 带 code：归类 failure（message/code/status），不回退', async () => {
    const fetchMock = stubFetchByRoute({
      '/api/engram/overview?scope=user': () => OK({ error: 'x', code: 'SOME' }, 500),
    })
    const outcome = await loadOverview('overview?scope=user', signal)
    expect(outcome).toEqual({ failure: { message: 'x', code: 'SOME', status: 500 } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
