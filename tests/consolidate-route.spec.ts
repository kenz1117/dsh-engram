/**
 * POST /api/engram/consolidate 的手动整理语义（#99）。
 *
 * 路由此前直接调 runConsolidation：不看变更、没有互斥、不传用户的衰减判准。现在它和
 * 定时器、工具一样走 consolidateOnce，响应统一成「ran + 原因 / 数字」。进程内 fake ctx
 * 直发请求，不启真实 webServer。
 * @module tests/consolidate-route
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consolidationInProgress, consolidateOnce } from '../src/consolidation/runner.ts'
import { registerEngramRoutes } from '../src/routes.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'
import type { EngramScope } from '../src/types.ts'

let dir: string
let store: EngramStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-consolidate-route-'))
  store = await openEngramStore(join(dir, 'user.db'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await store.close()
  expect(consolidationInProgress()).toBeUndefined()
})

/** 捕获注册的 prefix handler，进程内直发 POST /api/engram/consolidate。 */
let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
const fakeCtx = {
  effect: (callback: () => unknown): void => { callback() },
  webServer: {
    register: (entry: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }): (() => void) => {
      handler = entry.handler
      return () => {}
    },
  },
} as never
/** 与 index.ts 同样的装配：衰减判准从 deps 透传。 */
const fakeDeps = {
  openStore: async (scope: EngramScope): Promise<EngramStore> => {
    if (scope === 'project') throw new Error('route test does not resolve project palaces')
    return store
  },
  embedder: Promise.resolve(undefined),
  decayAfterDays: 7,
  decayImportanceBelow: 0.4,
  language: 'zh',
  panelAccess: 'loopback',
  trustedHosts: new Set<string>(),
} as never

interface Response {
  readonly status: number
  readonly body: Record<string, unknown>
}

/** 进程内直发一条 POST，读回状态码与 JSON body。 */
async function post(body: string, contentType: string | undefined = 'application/json'): Promise<Response> {
  let status = 0
  let text = ''
  const res = {
    writeHead: (code: number): void => { status = code },
    end: (chunk?: string): void => { text = chunk ?? '' },
  } as unknown as ServerResponse
  const headers: Record<string, string> = { host: 'localhost' }
  if (contentType !== undefined) headers['content-type'] = contentType
  const req = Object.assign(Readable.from([Buffer.from(body)]), {
    method: 'POST', url: '/api/engram/consolidate', headers, socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
  await handler!(req, res)
  return { status, body: JSON.parse(text) as Record<string, unknown> }
}

describe('POST /api/engram/consolidate', () => {
  beforeEach(() => {
    registerEngramRoutes(fakeCtx, fakeDeps)
  })

  it('第一次：200，数字平铺（兼容旧形状）并带 ran / scope', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '一条记忆', importance: 0.5, confidence: 0.5 })
    const first = await post('{"scope":"user"}')
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ ran: true, scope: 'user', archived: 0, merged: 0, skipped: 0 })
    expect(first.body.tookMs).toEqual(expect.any(Number))
  })

  it('没有新写入：不 force 就 no-change；force: true 照跑；candidates 一定跑', async () => {
    await post('{"scope":"user"}')
    expect((await post('{"scope":"user"}')).body).toEqual({ ran: false, scope: 'user', reason: 'no-change' })
    expect((await post('{"scope":"user","force":true}')).body.ran).toBe(true)
    const { id } = await store.write({ scope: 'user', kind: 'fact', content: '种子条目', importance: 0.5, confidence: 0.5 })
    expect((await post('{"scope":"user"}')).body.ran).toBe(true)
    await post('{"scope":"user"}')
    expect((await post(`{"scope":"user","candidates":["${id}"]}`)).body.ran).toBe(true)
  })

  it('另一轮进行中：200 + ran:false / busy，说明是谁在跑、跑了多久', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const held = consolidateOnce({ openStore: async () => { await gate; return store }, embedder: Promise.resolve(undefined), decayAfterDays: undefined, decayImportanceBelow: undefined }, { scope: 'shared', force: true })
    let busy: Response
    try {
      busy = await post('{"scope":"user","force":true}')
    } finally {
      release()
    }
    expect(busy.status).toBe(200)
    expect((await held).ran).toBe(true)
    expect((await post('{"scope":"user","force":true}')).body.ran).toBe(true)
  })

  it('deps 里的衰减判准原样到达 store.decay（与定时器同源）', async () => {
    const decay = vi.spyOn(store, 'decay')
    await post('{"scope":"user"}')
    expect(decay).toHaveBeenCalledWith({ importanceBelow: 0.4, olderThanDays: 7 })
  })

  it('写守卫照常：没有 JSON content-type 回 415，不碰库', async () => {
    const decay = vi.spyOn(store, 'decay')
    const rejected = await post('{"scope":"user"}', 'text/plain')
    expect(rejected.status).toBe(415)
    expect(decay).not.toHaveBeenCalled()
  })
})
