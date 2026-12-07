import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as Engram from '../src/index.ts'
import { INGEST_DONE_OP, INGEST_PENDING_OP, encodeTurnKey } from '../src/ingest/hook.ts'
import { openEngramStore } from '../src/store/sqlite.ts'

/**
 * #70 回归：末轮摄取在宿主关停期的可恢复性。
 *
 * 背景（2026-12-05 实测：真实 headless DSH 0.2.3-alpha.2 + 本地 mock LLM 端点）：
 *   0.13.17 —— 卸载先关库，辅助 LLM 调用回来后写 done 键撞上已 finalize 的语句：
 *     `statement has been finalized`；op_log 里只有 `ingest-pending` 没有 `ingest-done`，
 *     记忆正文写进去了但完成标记丢了，下个会话重放再失败一次（pending 永不清空）。
 *   0.13.18 —— 加了在飞登记簿，卸载前先 drain 再关库；可 drain 等的正是「末轮摄取收尾」，
 *     而这个收尾依赖会话日志投递与卸载收尾——也就是 drain 自己在阻塞的那件事：
 *     drain 等摄取 → 摄取等卸载 → 卸载等 drain。宿主关停宽限期到点强杀进程，
 *     整轮摄取被腰斩：**正文没写、done 没有、pending 也没有**——末轮记忆彻底无处可寻，
 *     连「下个会话补做」的兜底都失效（pending 只在失败分支才写，来不及落）。
 *
 * 本文件把「兜底凭据」这条不变量钉住：
 *   辅助调用**仍在飞**时，`ingest-pending` 就必须已经落库——这样任何猝死（宿主强杀、
 *   断电、OOM）都还有重放凭据。0.13.18（pending 只在失败后才写）下本用例是红的；
 *   修法「先落 pending 再干活」（#70 方案 A）已落地，本不变量成为无条件断言，
 *   修法与实测记录见 docs/plans/2026-12-05-issue-70-drain-deadlock.md。
 */

let root: string | undefined
let context: Context | undefined

/** llm 替身的可切换行为：delayMs 之后返回一段文本（delayMs 很大即视为「一直挂起」）。 */
let llmBehavior: { delayMs: number, text: string } | undefined
/** 替身是否真的被叫到（用来确认辅助调用确实在飞）。 */
let llmCalled = false

const llmDouble = {
  name: 'test-engram-llm-pending',
  apply(ctx: Context): void {
    ctx.provide('llm', {
      stream: async function* (params: { route?: unknown }) {
        llmCalled = true
        const behavior = llmBehavior
        if (behavior === undefined) {
          throw new Error('llm offline in test')
          // biome-ignore lint/correctness/noUnreachable: 离线桩故意首拍即抛；yield 只为满足生成器签名
          yield params
        }
        await new Promise(resolve => setTimeout(resolve, behavior.delayMs))
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: behavior.text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: behavior.text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
      listConfigurableProviders: () => [],
    } as never)
    ctx.provide('settings', { describe: async () => [] } as never)
    ctx.provide('credentials', { resolve: async () => undefined } as never)
  },
}

/** 六行 cordis.yml（webserver + system-prompt + tools + llm 替身 + engram）经真实 Loader 启动。 */
async function loadPlugin(): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-engram-pending-'))
  const dbPath = join(root, 'engram', 'user.db')
  // 先建库：分库是按需打开的，审计断言需要一个真实文件。
  const seed = await openEngramStore(dbPath)
  await seed.close()
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: 'virtual:engram-llm'",
    "- name: '@kenz1117/dsh-engram'",
    '  config:',
    `    dbDir: '${join(root, 'engram')}'`,
    "    language: 'zh'",
    "    ingest: 'light'",
    "    reflect: 'off'",
    '',
  ].join('\n'))

  context = new Context()
  context.baseUrl = `${pathToFileURL(root).href}/`
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-host-webserver', HttpServer],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['virtual:engram-llm', llmDouble],
    ['@kenz1117/dsh-engram', Engram],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  await new Promise(resolve => setTimeout(resolve, 300))
  return context
}

/** 末轮会话事件：够一次末轮摄取切片（turn/start + 用户文本 + 路由头）。 */
const FINAL_TURN_EVENTS = [
  { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
  { type: 'user/message', data: { content: [{ type: 'text', text: '请记住：会议室在 5 楼东侧。' }] }, seq: 2, time: Date.now() },
  { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 3, time: Date.now() },
]

/** 读审计行计数。 */
async function auditCounts(dbPath: string, sessionId: string, turn: number): Promise<{ done: number, pending: number }> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    const key = encodeTurnKey(sessionId, turn)
    const done = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_DONE_OP, key) as { n: number }
    const pending = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_PENDING_OP, key) as { n: number }
    return { done: done.n, pending: pending.n }
  } finally {
    db.close()
  }
}

afterEach(async () => {
  llmBehavior = undefined
  llmCalled = false
  await context?.fiber?.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  vi.unstubAllGlobals()
})

describe('末轮摄取在关停期的可恢复性（#70）', () => {
  it('辅助调用仍在飞时，末轮摄取必须已经留下可重放的 pending 键', { timeout: 60_000 }, async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline in test') }))

    const loaded = await loadPlugin()
    // 30s ≫ 摄取的 5s 预算：辅助调用在整个断言窗口里都在飞。
    llmBehavior = { delayMs: 30_000, text: JSON.stringify([{ content: '会议室在 5 楼东侧', kind: 'fact', importance: 0.8 }]) }
    const sessionId = 'sess-pending'
    loaded.emit('session/disposed', { id: sessionId, snapshotEvents: () => FINAL_TURN_EVENTS } as never)

    // 等摄取走到辅助调用：此刻它既没成功也没失败。
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(llmCalled).toBe(true)

    const counts = await auditCounts(join(root!, 'engram', 'user.db'), sessionId, 1)
    // 修复后不变量（无条件）：辅助调用在飞 ⇒ pending 已在盘上，done 未写。
    expect(counts.pending).toBe(1)
    expect(counts.done).toBe(0)
  })

  it('辅助调用正常返回时，末轮摄取写 done 键且不留 pending', { timeout: 60_000 }, async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline in test') }))

    const loaded = await loadPlugin()
    llmBehavior = { delayMs: 50, text: JSON.stringify([{ content: '会议室在 5 楼东侧', kind: 'fact', importance: 0.8 }]) }
    const sessionId = 'sess-done'
    loaded.emit('session/disposed', { id: sessionId, snapshotEvents: () => FINAL_TURN_EVENTS } as never)

    await new Promise(resolve => setTimeout(resolve, 800))
    const counts = await auditCounts(join(root!, 'engram', 'user.db'), sessionId, 1)
    expect(counts.done).toBe(1)
    expect(counts.pending).toBe(0)
  })
})
