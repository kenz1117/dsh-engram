/**
 * GET /api/engram/corridor 回归测试（去 exportAll 整库物化）：
 *  1. 响应与旧版基于 exportAll() 的口径完全等价（nodes / edges / total / title 截断 / status 过滤 / limit 截顶）；
 *  2. 确认路由不再调用 store.exportAll()；
 *  3. GET /api/engram/corridor?scope=shared 在 shared.db 缺失时返回空图且不建库。
 */

import { existsSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { registerEngramRoutes } from '../src/routes.ts'
import type { RouteDeps } from '../src/routes.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'
import type { EngramScope, EngramStatus, MemoryId } from '../src/types.ts'

let tempDir: string | undefined
let ctx: Context | undefined
let server: Server | undefined
const openStores: EngramStore[] = []

async function getJson(port: number, path: string): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

async function mountCorridorServer(dbDir: string, storeForScope: (scope: EngramScope) => Promise<EngramStore>): Promise<number> {
  const routes: Array<{ path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }> = []
  const httpServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const matched = routes.find(entry => pathname === entry.path || pathname.startsWith(`${entry.path}/`))
    if (matched === undefined) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    void Promise.resolve(matched.handler(req, res))
  })
  server = httpServer
  await new Promise<void>(resolve => { httpServer.listen(0, '127.0.0.1', () => resolve()) })
  const address = httpServer.address()
  if (address === null || typeof address === 'string') throw new Error('expected TCP port')

  const context = new Context()
  ctx = context
  context.provide('webServer', {
    port: address.port,
    register: (entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }) => {
      routes.push(entry)
      return () => {
        const index = routes.indexOf(entry)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  } as never)

  // 路由共用一份依赖契约。走廊不应触发维护、字典或回填操作。
  const unused = (): never => { throw new Error('unexpected dependency in corridor test') }
  const deps: RouteDeps = {
    openStore: storeForScope,
    closeStores: async () => {},
    projects: {
      list: async () => [],
      recent: async () => null,
      open: async () => ({
        store: await storeForScope('project'),
        project: {
          dbName: 'project-test.db',
          title: 'test',
          path: null,
          kind: 'process',
          source: 'cwd',
          workspaceId: null,
          exists: true,
          memories: null,
        },
      }),
    },
    exportDir: join(dbDir, 'exports'),
    mirrorDir: join(dbDir, 'palaces'),
    dbDir,
    dshHome: dbDir,
    ingest: 'off',
    reflect: 'off',
    pluginVersion: '0.13.26-test',
    language: 'zh',
    panelAccess: 'loopback',
    trustedHosts: new Set<string>(),
    embedder: Promise.resolve(undefined),
    registry: unused,
    dictionaryLanguages: unused,
    dictionary: { read: unused, write: unused, create: unused },
    dictionaryFill: unused,
    localePacks: unused,
    baseStates: unused,
    schemaCurrent: 0,
    upgradeBase: unused,
    palaceLanguage: unused,
    writeBaseLabels: unused,
    convertBases: unused,
    writePalaceLanguage: unused,
    palaceChangeWindowSec: 0,
    get palaceGuard(): never { return unused() },
    palaceCurrentLanguage: unused,
    convertAvailable: false,
    get history(): never { return unused() },
    get jev(): never { return unused() },
  }
  registerEngramRoutes(context, deps)
  return address.port
}

afterEach(async () => {
  await ctx?.fiber?.dispose()
  ctx = undefined
  if (server !== undefined) {
    const closing = server
    server = undefined
    await new Promise<void>(resolve => { closing.close(() => resolve()) })
  }
  while (openStores.length > 0) {
    const store = openStores.pop()
    if (store !== undefined) await store.close()
  }
  if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true })
  tempDir = undefined
  vi.restoreAllMocks()
})

describe('GET /api/engram/corridor（不经 exportAll 物化整库）', () => {
  it('返回结果与 exportAll 参考口径逐字段一致，且全程不调用 exportAll()', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'engram-corridor-route-'))
    const userStore = await openEngramStore(join(tempDir, 'user.db'))
    openStores.push(userStore)

    // 写入 55 条 active（超最小 limit 50）+ 1 条 archived + 1 条 forgotten，并挂边和向量。
    const ids: MemoryId[] = []
    for (let index = 0; index < 55; index += 1) {
      const content = index === 0
        ? '这是一条超过四十个字符的长记忆内容用于验证走廊图标题截断行为与旧版完全一致_尾部多余字符'
        : `记忆条目 #${String(index).padStart(2, '0')}`
      const written = await userStore.write({
        scope: 'user',
        kind: index % 2 === 0 ? 'fact' : 'skill',
        content,
        importance: 0.99 - index * 0.01,
        confidence: 0.9,
        embedding: new Float32Array(4).fill(0.1),
      })
      ids.push(written.id)
    }
    const archived = await userStore.write({ scope: 'user', kind: 'decision', content: '已归档决策', importance: 1.0, confidence: 1.0 })
    await userStore.supersedeMany({ scope: 'user', kind: 'decision', content: '替代后的决策', importance: 0.5, confidence: 0.5 }, [archived.id])
    const forgotten = await userStore.write({ scope: 'user', kind: 'episode', content: '已遗忘记忆', importance: 1.0, confidence: 1.0 })
    await userStore.forget(forgotten.id)

    await userStore.linkEdge(ids[0]!, ids[1]!, 'related')
    await userStore.linkEdge(ids[0]!, ids[54]!, 'supports')
    await userStore.linkEdge(ids[0]!, forgotten.id, 'refines')

    // 先用真实 exportAll 算出参考预期（之后给 exportAll 套 spy，确保路由绝不调用它）。
    const snapshot = await userStore.exportAll()
    const computeExpected = (statuses: readonly EngramStatus[], limit: number) => {
      const allowed = new Set<string>(statuses)
      const matching = snapshot.records.filter(record => allowed.has(record.status))
      const capped = [...matching]
        .sort((a, b) => (b.importance * b.confidence) - (a.importance * a.confidence))
        .slice(0, limit)
      const nodes = capped.map(record => ({
        id: record.id,
        scope: record.scope,
        kind: record.kind,
        status: record.status,
        importance: record.importance,
        confidence: record.confidence,
        title: record.content.length > 40 ? `${record.content.slice(0, 40)}…` : record.content,
      }))
      const nodeIds = new Set(nodes.map(node => node.id))
      const edges = snapshot.edges
        .filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to))
        .map(edge => ({ id: `${edge.from}-${edge.to}-${edge.type}`, from: edge.from, to: edge.to, type: edge.type }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return { scope: 'user', nodes, edges, total: matching.length }
    }

    const exportAllSpy = vi.spyOn(userStore, 'exportAll')
    const port = await mountCorridorServer(tempDir, async () => userStore)

    // 1. 默认 status=active、limit=50（截顶）：节点 50 条，total=56，ids[0]->ids[54] 因 ids[54] 被截掉而不出现。
    const resActive = await getJson(port, '/api/engram/corridor?scope=user&limit=50')
    expect(resActive.status).toBe(200)
    expect(resActive.json).toEqual(computeExpected(['active'], 50))
    expect(exportAllSpy).not.toHaveBeenCalled()

    // 2. status=active,archived、limit=400：包含 archived（排第 1）和所有 active 边，不含 forgotten。
    const resBoth = await getJson(port, '/api/engram/corridor?scope=user&status=active,archived')
    expect(resBoth.status).toBe(200)
    expect(resBoth.json).toEqual(computeExpected(['active', 'archived'], 400))
    expect(exportAllSpy).not.toHaveBeenCalled()
  })

  it('GET /api/engram/corridor?scope=shared 在 shared.db 缺失时返回空图且不建库', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'engram-corridor-shared-'))
    const openSpy = vi.fn(async (scope: EngramScope): Promise<EngramStore> => {
      throw new Error(`unexpected openStore(${scope})`)
    })
    const port = await mountCorridorServer(tempDir, openSpy)

    const res = await getJson(port, '/api/engram/corridor?scope=shared&status=active,archived')
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ scope: 'shared', nodes: [], edges: [], total: 0 })
    expect(openSpy).not.toHaveBeenCalled()
    expect(existsSync(join(tempDir, 'shared.db'))).toBe(false)
  })
})
