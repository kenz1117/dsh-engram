/**
 * 宿主级备份/恢复与 jobs.db 隔离回归（方案 C12）：
 * 通过真实 Cordis Context + HttpServer + Engram（reflect: 'auto'）端到端验证：
 *  1. GET /api/engram/registry 普查排除 jobs.db（不再出现 unreadable 红卡）；
 *  2. POST /api/engram/backup → 脏写 → POST /api/engram/restore-backup 在 reflect worker
 *     持有在途任务时先停 worker、再关主库、成功换库、恢复后重启 worker 且后续事件仍可入队；
 *  3. restore-backup 失败时，finally 同样重启 reflect worker，不留死队列。
 */

import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { openJobQueue } from '../src/jobs/queue.ts'
import { resolveProjectIdentity } from '../src/project/identity.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import * as Engram from '../src/index.ts'

let root: string | undefined
let ctx: Context | undefined
let server: Server | undefined

async function call(port: number, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      ...(payload === undefined
        ? {}
        : { headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } }),
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json: unknown
        try { json = JSON.parse(text) } catch { json = undefined }
        resolve({ status: res.statusCode ?? 0, json })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

beforeEach(() => {
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init)
    throw new Error(`offline in test: ${url}`)
  }))
})

afterEach(async () => {
  await ctx?.fiber?.dispose()
  ctx = undefined
  if (server !== undefined) {
    const closing = server
    server = undefined
    await new Promise<void>(resolve => { closing.close(() => resolve()) })
  }
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountHost(options: {
  readonly prepare?: (dbDir: string) => Promise<void>
  readonly onLlmStream?: (params: { signal?: AbortSignal }) => Promise<void>
}): Promise<{ port: number; dbDir: string; ctx: Context }> {
  root = await mkdtemp(join(tmpdir(), 'engram-backup-host-'))
  const dbDir = join(root, 'engram')
  const seed = await openEngramStore(join(dbDir, 'user.db'))
  await seed.write({ scope: 'user', kind: 'fact', content: '原始备份记忆', importance: 0.8 })
  await seed.close()
  await options.prepare?.(dbDir)

  const context = new Context()
  ctx = context
  context.provide('tools', { register: () => () => {} } as never)
  context.provide('llm', {
    stream: async function* (params: { signal?: AbortSignal }) {
      if (options.onLlmStream !== undefined) await options.onLlmStream(params)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '[]' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '[]' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
  } as never)
  const routes: Array<{ path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }> = []
  const httpServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const matched = routes.find(entry => pathname === entry.path || pathname.startsWith(`${entry.path}/`))
    if (matched === undefined) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    void Promise.resolve(matched.handler(req, res)).catch((error: unknown) => {
      if (!res.headersSent) {
        res.statusCode = 500
        res.end(error instanceof Error ? error.message : String(error))
      }
    })
  })
  server = httpServer
  await new Promise<void>(resolve => { httpServer.listen(0, '127.0.0.1', () => resolve()) })
  const address = httpServer.address()
  if (address === null || typeof address === 'string') throw new Error('expected TCP port')
  const port = address.port

  context.provide('webServer', {
    port,
    register: (entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }) => {
      routes.push(entry)
      return () => {
        const idx = routes.indexOf(entry)
        if (idx >= 0) routes.splice(idx, 1)
      }
    },
  } as never)
  await context.plugin(Engram, {
    dbDir,
    language: 'zh',
    reflect: 'auto',
    consolidation: { enabled: false },
  })
  await new Promise(resolve => setTimeout(resolve, 150))
  return { port, dbDir, ctx: context }
}

function makeFakeSession(id: string) {
  return {
    id,
    header: {},
    snapshotEvents: () => [
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() },
    ],
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(settle => { resolve = settle })
  return { promise, resolve }
}

async function seedObservations(dir: string): Promise<void> {
  // 至少 3 条 observation 才会触发真实的 reflect LLM 调用。
  const store = await openEngramStore(join(dir, 'user.db'))
  for (let index = 1; index <= 3; index += 1) {
    await store.write({ scope: 'user', kind: 'episode', content: `待巩固观察 ${String(index)}`, importance: 0.7 })
  }
  await store.close()
}

describe('宿主备份/恢复与 jobs.db 协同（C12）', () => {
  it('registry 普查排除 jobs.db；换库前停在途 reflect worker，恢复后重启且可继续入队', async () => {
    const started = deferred()
    let abortedDuringRestore = false

    const { port, dbDir, ctx: hostCtx } = await mountHost({
      prepare: seedObservations,
      onLlmStream: async ({ signal }) => {
        started.resolve()
        await new Promise<void>((_, reject) => {
          const onAbort = (): void => {
            abortedDuringRestore = true
            reject(signal?.reason ?? new DOMException('aborted', 'AbortError'))
          }
          if (signal?.aborted) {
            onAbort()
            return
          }
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      },
    })

    // 1. 普查（GET /api/engram/registry）不能把 jobs.db 当成记忆宫殿库报错。
    const registry = await call(port, 'GET', '/api/engram/registry')
    expect(registry.status).toBe(200)
    const bases = (registry.json as { bases: { file: string }[] }).bases
    expect(bases.map(base => base.file)).toContain('user.db')
    expect(bases.map(base => base.file)).not.toContain('jobs.db')

    // 2. 先创建备份（归档不应含 jobs.db）。
    const backup = await call(port, 'POST', '/api/engram/backup', {})
    expect(backup.status).toBe(200)
    const archivePath = (backup.json as { archivePath: string }).archivePath
    const archiveName = basename(archivePath)

    // 3. 写入脏记忆，模拟恢复前的新增变动。
    const store = await openEngramStore(join(dbDir, 'user.db'))
    await store.write({ scope: 'user', kind: 'fact', content: '恢复前写入的脏记忆', importance: 0.9 })
    await store.close()

    // 4. 触发一次 reflect 作业并等到它进入 LLM 调用（此时 worker 正在运行并打开过 user.db）。
    ;(hostCtx as unknown as { emit: (event: string, ...args: unknown[]) => void }).emit('session/disposed', makeFakeSession('sess-inflight'))
    await started.promise

    // 5. 执行恢复：beforeRestore 必须先中止在途 worker，随后 closeStores + restoreBackup 成功。
    const restore = await call(port, 'POST', '/api/engram/restore-backup', { archivePath: archiveName })
    expect(restore.status).toBe(200)
    expect(abortedDuringRestore).toBe(true)

    // 6. 列表应读到恢复后的原始记忆，脏记忆消失。
    const list = await call(port, 'GET', '/api/engram/list?scope=user&limit=20')
    expect(list.status).toBe(200)
    const contents = (list.json as { records: { content: string }[] }).records.map(item => item.content)
    expect(contents).toContain('原始备份记忆')
    expect(contents).not.toContain('恢复前写入的脏记忆')

    // 7. worker 在恢复后已重启，后续 session/disposed 事件仍能入队（未指向旧已停实例）。
    ;(hostCtx as unknown as { emit: (event: string, ...args: unknown[]) => void }).emit('session/disposed', makeFakeSession('sess-after-restore'))
    const jobs = await call(port, 'GET', '/api/engram/jobs?limit=20')
    expect(jobs.status).toBe(200)
    const ids = (jobs.json as { items: { id: string }[] }).items.map(job => job.id)
    expect(ids).toContain('reflect:sess-after-restore:user:1')
  })

  it.each([
    { outcome: '恢复成功后补投', status: 200, unload: false },
    { outcome: '恢复失败后补投', status: 400, unload: false },
    { outcome: '恢复途中卸载则不再投递', status: 200, unload: true },
  ])('worker 暂停时发生 session/disposed，$outcome', async ({ status, unload }) => {
    const started = deferred()
    const stopping = deferred()
    const resume = deferred()
    let first = true
    const { port, dbDir, ctx: hostCtx } = await mountHost({
      prepare: seedObservations,
      onLlmStream: async ({ signal }) => {
        if (!first || signal === undefined) return
        first = false
        started.resolve()
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        // stop 已摘下旧 worker，等待在途作业返回后才能换库。
        stopping.resolve()
        await resume.promise
        throw signal.reason
      },
    })
    const projectPath = join(dbDir, resolveProjectIdentity(dbDir).dbName)
    await (await openEngramStore(projectPath)).close()
    const backup = await call(port, 'POST', '/api/engram/backup', {})
    expect(backup.status).toBe(200)
    const archivePath = (backup.json as { archivePath: string }).archivePath
    if (status === 400) await writeFile(archivePath, 'not-a-valid-gzip')
    else await rm(projectPath) // 成功路径中，收到事件时项目库尚不存在，恢复后才有。

    hostCtx.emit('session/disposed', makeFakeSession('inflight') as never)
    await started.promise
    const restore = call(port, 'POST', '/api/engram/restore-backup', { archivePath: basename(archivePath) })
    await stopping.promise
    let disposing: Promise<void> | undefined
    try {
      const session = { ...makeFakeSession('during-restore'), header: { cwd: dbDir } }
      hostCtx.emit('session/disposed', session as never)
      // 观察器同步返回后，宿主可立即分离事件源。
      session.snapshotEvents = () => []
      session.header.cwd = ''
      if (unload) disposing = hostCtx.fiber?.dispose()
    } finally {
      resume.resolve()
    }
    expect((await restore).status).toBe(status)
    await disposing
    if (unload) ctx = undefined

    const queue = await openJobQueue(join(dbDir, 'jobs.db'))
    try {
      const user = queue.get('reflect:during-restore:user:1')
      const project = queue.get('reflect:during-restore:project:1')
      if (unload) {
        expect(user).toBeUndefined()
        expect(project).toBeUndefined()
      } else {
        expect(user?.payload).toMatchObject({ route: { provider: 'deepseek', model: 'deepseek-v4' }, eventSeq: 1 })
        expect(project?.payload).toMatchObject({ cwd: dbDir, eventSeq: 1 })
      }
    } finally {
      queue.close()
    }
  })

  it('restore-backup 失败后，finally 仍会重启 reflect worker', async () => {
    const { port, dbDir, ctx: hostCtx } = await mountHost({})
    const badArchive = join(dbDir, 'bad-backup.tar.gz')
    await writeFile(badArchive, 'not-a-valid-gzip')

    const failed = await call(port, 'POST', '/api/engram/restore-backup', { archivePath: 'bad-backup.tar.gz' })
    expect(failed.status).toBe(400)

    // 恢复失败后 worker 必须仍然活着，能继续接收新作业并查到队列。
    ;(hostCtx as unknown as { emit: (event: string, ...args: unknown[]) => void }).emit('session/disposed', makeFakeSession('sess-after-failed-restore'))
    const jobs = await call(port, 'GET', '/api/engram/jobs?limit=20')
    expect(jobs.status).toBe(200)
    const ids = (jobs.json as { items: { id: string }[] }).items.map(job => job.id)
    expect(ids).toContain('reflect:sess-after-failed-restore:user:1')

    // 同时核验 jobs.db 本体还在盘上且可读。
    const queue = await openJobQueue(join(dbDir, 'jobs.db'))
    expect(queue.get('reflect:sess-after-failed-restore:user:1')).toBeDefined()
    queue.close()
  })
})
