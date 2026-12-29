/**
 * 管理列表的服务端到期筛选 + 单页上限（B3）。
 *
 * 面板记录页的「复习队列」筛选原先只拉 review-due?limit=50 的前 50 个 id 再页内过滤，
 * 到期条目一多就漏。改为 list 接口支持 due=1 由 SQL 直接筛（谓词与 dueReviews 逐字一致），
 * 单页上限从 100 提到 500 供「加载更多」一次拉全量。store 级钉死口径与排序，路由级
 * 用进程内 fake ctx 直发请求钉死 query 解析与上限夹取，不启真实 webServer。
 * @module tests/list-due
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openEngramStore } from '../src/store/sqlite.ts'
import { registerEngramRoutes } from '../src/routes.ts'
import type { EngramStore } from '../src/store/interface.ts'
import type { EngramScope } from '../src/types.ts'

/** 一天的毫秒数：造逾期 / 未来到期条目用。 */
const DAY = 86_400_000

let dir: string
let store: EngramStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-list-due-'))
  store = await openEngramStore(join(dir, 'user.db'))
})
afterEach(async () => {
  await store.close()
})

describe('store.list 的 due 筛选（口径同 dueReviews）', () => {
  it('due=true 只回已到期条目，total 同口径；不传 due 时不过滤', async () => {
    const overdue = await store.write({ scope: 'user', kind: 'fact', content: '到期甲', initialReviewAt: Date.now() - DAY })
    await store.write({ scope: 'user', kind: 'fact', content: '未来乙', initialReviewAt: Date.now() + DAY })
    await store.write({ scope: 'user', kind: 'preference', content: '没排期丙', initialReviewAt: null })
    await store.write({ scope: 'user', kind: 'skill', content: '没排期丁', initialReviewAt: null })
    const due = await store.list({ scope: 'user', due: true, limit: 50, offset: 0 })
    expect(due.records.map(record => record.id)).toEqual([overdue.id])
    expect(due.total).toBe(1)
    const all = await store.list({ scope: 'user', limit: 50, offset: 0 })
    expect(all.total).toBe(4)
  })

  it('due 与 status/kind/q 叠加：各自过滤后取交集', async () => {
    const overdueFact = await store.write({ scope: 'user', kind: 'fact', content: '叠加事实', initialReviewAt: Date.now() - DAY })
    const overduePreference = await store.write({ scope: 'user', kind: 'preference', content: '叠加偏好', initialReviewAt: Date.now() - DAY })
    await store.write({ scope: 'user', kind: 'fact', content: '没排期事实', initialReviewAt: null })
    const withKind = await store.list({ scope: 'user', due: true, kind: 'fact', limit: 50, offset: 0 })
    expect(withKind.records.map(record => record.id)).toEqual([overdueFact.id])
    expect(withKind.total).toBe(1)
    const withStatus = await store.list({ scope: 'user', due: true, status: 'active', limit: 50, offset: 0 })
    expect(withStatus.total).toBe(2)
    const withQ = await store.list({ scope: 'user', due: true, q: '偏好', limit: 50, offset: 0 })
    expect(withQ.records.map(record => record.id)).toEqual([overduePreference.id])
  })

  it('两条都逾期时按 next_review_at ASC（最逾期的在前）', async () => {
    const worse = await store.write({ scope: 'user', kind: 'fact', content: '逾期三天', initialReviewAt: Date.now() - 3 * DAY })
    const less = await store.write({ scope: 'user', kind: 'fact', content: '逾期一天', initialReviewAt: Date.now() - DAY })
    // 同毫秒写入会让 created_at 撞值、排序断言失真：显式铺开且让 worse 更旧，
    // 这样 created_at 倒序与 next_review_at ASC 给出相反的顺序，钉死排序确实来自复习时间。
    const { DatabaseSync } = await import('node:sqlite')
    const raw = new DatabaseSync(join(dir, 'user.db'))
    const base = Date.now()
    raw.prepare('UPDATE nodes SET created_at = ? WHERE id = ?').run(base - 3000, worse.id)
    raw.prepare('UPDATE nodes SET created_at = ? WHERE id = ?').run(base - 1000, less.id)
    raw.close()
    const due = await store.list({ scope: 'user', due: true, limit: 50, offset: 0 })
    expect(due.records.map(record => record.id)).toEqual([worse.id, less.id])
  })

  it('due=true 不含 forgotten 状态的逾期条目', async () => {
    const overdue = await store.write({ scope: 'user', kind: 'fact', content: '到期后闭馆', initialReviewAt: Date.now() - DAY })
    await store.forget(overdue.id)
    const due = await store.list({ scope: 'user', due: true, limit: 50, offset: 0 })
    expect(due.total).toBe(0)
    expect(due.records).toHaveLength(0)
  })
})

/** 路由级 fake：捕获注册的 prefix handler，进程内直发 GET /api/engram/list。 */
let listHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
const fakeCtx = {
  effect: (callback: () => unknown): void => { callback() },
  webServer: {
    register: (entry: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }): (() => void) => {
      listHandler = entry.handler
      return () => {}
    },
  },
} as never
const fakeDeps = {
  openStore: async (scope: EngramScope): Promise<EngramStore> => {
    if (scope !== 'user') throw new Error(`route test only opens user scope, got: ${scope}`)
    return store
  },
  panelAccess: 'loopback' as const,
  trustedHosts: new Set<string>(),
} as never

/** list 响应的形状（路由只回 records + total）。 */
interface ListResponse {
  readonly status: number
  readonly records: readonly { readonly id: string }[]
  readonly total: number
}

/** 进程内直发 GET /api/engram/list，读回状态码与 JSON body。 */
async function callList(query: string): Promise<ListResponse> {
  let status = 0
  let text = ''
  const res = {
    writeHead: (code: number): void => { status = code },
    end: (chunk?: string): void => { text = chunk ?? '' },
  } as unknown as ServerResponse
  const req = {
    method: 'GET',
    url: `/api/engram/list?${query}`,
    headers: { host: 'localhost' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage
  await listHandler!(req, res)
  const body = JSON.parse(text) as { records: { id: string }[]; total: number }
  return { status, records: body.records, total: body.total }
}

describe('GET /api/engram/list 的 due 参数与 limit 上限', () => {
  beforeEach(() => {
    registerEngramRoutes(fakeCtx, fakeDeps)
  })

  it('due=1 / due=true 由服务端筛到期，未来与未排期不混入', async () => {
    const overdue = await store.write({ scope: 'user', kind: 'fact', content: '路由到期甲', initialReviewAt: Date.now() - DAY })
    await store.write({ scope: 'user', kind: 'fact', content: '路由未来乙', initialReviewAt: Date.now() + DAY })
    await store.write({ scope: 'user', kind: 'fact', content: '路由没排期丙', initialReviewAt: null })
    const byOne = await callList('scope=user&due=1&limit=50')
    expect(byOne.records.map(record => record.id)).toEqual([overdue.id])
    expect(byOne.total).toBe(1)
    expect((await callList('scope=user&due=true&limit=50')).total).toBe(1)
    expect((await callList('scope=user&limit=50')).total).toBe(3)
  })

  it('limit=1000 被夹到 500：501 条只回 500；limit=100 照常回 100', async () => {
    for (let i = 0; i < 501; i++) {
      await store.write({ scope: 'user', kind: 'fact', content: `上限条目 ${String(i)}`, initialReviewAt: null })
    }
    const overCap = await callList('scope=user&limit=1000')
    expect(overCap.records).toHaveLength(500)
    expect(overCap.total).toBe(501)
    const atCap = await callList('scope=user&limit=500')
    expect(atCap.records).toHaveLength(500)
    const standard = await callList('scope=user&limit=100')
    expect(standard.records).toHaveLength(100)
    expect(standard.total).toBe(501)
  })
})
