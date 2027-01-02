import { messageVocabulary } from '../src/i18n/messages.ts'
import type { EpisodeTimelineAroundResponse } from '../src/types.ts'

/**
 * REAL-composition coverage：测试用 cordis.yml 经真实 Loader 装载
 * webserver + system-prompt + tools + llm 替身 + dsh-engram，HTTP 断言
 * 管理页与 /api/engram/* 全链路（列表/统计/修正/遗忘/导出/复习队列/回环写守卫），
 * 以及 15 个工具注册与 fiber 卸载（HMR 安全）。替身只用于外部网络
 *（fetch 一律拒绝，嵌入器立即降级——降级路径本身是被测行为的一部分）
 * 与 llm 辅助调用端点。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as netConnect } from 'node:net'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { openEngramStore } from '../src/store/sqlite.ts'
import { INGEST_DONE_OP, INGEST_PENDING_OP, encodeTurnKey, markPendingIngest } from '../src/ingest/hook.ts'
import { openJobQueue } from '../src/jobs/queue.ts'
import { readMigrationPointer, resolveProjectIdentity } from '../src/project/identity.ts'
import * as Engram from '../src/index.ts'
import { evidenceBatches } from '../src/retrieve/evidence.ts'

let root: string | undefined
let context: Context | undefined

beforeEach(() => {
  // 外网一律拒绝（嵌入模型下载立即失败，插件按设计降级）；本地回环放行给 API 断言用 fetch。
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init)
    throw new Error(`offline in test: ${url}`)
  }))
})

afterEach(async () => {
  await context?.fiber?.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 记录 llm 替身收到的调用参数（断言辅助调用的路由与会话归属）。 */
const llmCalls: { route?: unknown; provider?: unknown; model?: unknown; sessionId?: unknown; purpose?: unknown }[] = []

/**
 * 替身的可切换行为：设置后 stream 先等 delayMs 再返回一段文本（或按 respond 回调按路由响应/抛错）；
 * 不设置时仍是「离线即抛」（现有用例依赖这个默认）。#70 用例靠它制造「卸载先关库」的窗口。
 */
let llmBehavior: {
  delayMs: number
  text?: string
  respond?: (params: { provider?: string; model?: string; purpose?: string }) => string
} | undefined

/** llm 服务替身：辅助调用端点存在但不可用（摄取/蒸馏运行时失败路径不属于本测试）。 */
const llmDouble = {
  name: 'test-engram-llm',
  apply(ctx: Context): void {
    ctx.provide('llm', {
      stream: async function* (params: { route?: unknown; provider?: string; model?: string; purpose?: string; sessionId?: unknown }) {
        llmCalls.push(params)
        const behavior = llmBehavior
        if (behavior === undefined) {
          throw new Error('llm offline in test')
          // biome-ignore lint/correctness/noUnreachable: 离线桩故意首拍即抛；yield 只为满足生成器签名
          yield params
        }
        await new Promise(resolve => setTimeout(resolve, behavior.delayMs))
        const text = behavior.respond !== undefined ? behavior.respond(params) : (behavior.text ?? '')
        // 最小合法流：block-start → text-delta → block-end → finish(stop)。
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      // 模型清单（面板「辅助模型」下拉的数据源）。
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
      // Настраиваемые провайдеры: мост Jev берёт отсюда id провайдера и путь к его настройкам.
      listConfigurableProviders: () => [{
        provider: 'aitunnel',
        displayName: 'AITunnel',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'aitunnel'],
      }],
    } as never)
    // Настройки провайдера и хранилище секретов: адрес и ключ Jev берёт только отсюда,
    // сам он их не хранит — это и проверяют тесты ниже.
    ctx.provide('settings', {
      describe: async () => [{
        ns: 'llm-pi-ai',
        value: {
          providers: {
            aitunnel: {
              displayName: 'AITunnel',
              apiKeyEnv: 'AITUNNEL_API_KEY',
              baseURL: 'https://api.aitunnel.ru/v1',
              models: [{ id: 'jev-1.13', name: 'Jev 1.13' }],
            },
          },
        },
      }],
    } as never)
    ctx.provide('credentials', {
      resolve: async (ref: string) => (ref === 'AITUNNEL_API_KEY' ? { value: 'host-provider-key' } : undefined),
    } as never)
  },
}

const EXPECTED_TOOLS = [
  'engram_assess', 'engram_audit_forgotten', 'engram_consolidate', 'engram_distill', 'engram_episode_timeline', 'engram_examine',
  'engram_export', 'engram_facts', 'engram_forget', 'engram_import', 'engram_ingest_history', 'engram_language_guide',
  'engram_neighbors', 'engram_profile_edit',
  'engram_reflect', 'engram_report', 'engram_review', 'engram_review_queue', 'engram_save', 'engram_search', 'engram_stats',
  'engram_timeline', 'engram_tour', 'engram_update',
]

/** 预置到 user 库的待补做摄取键（跨会话 pending 重放用例用）。 */
interface PendingSeed {
  readonly sessionId: string
  readonly turn: number
}

/** 会话持久化替身：新版 dsh 的句柄式 API（`list()` 给快照，日志经 `open(id,'read')` 句柄读，
 *  句柄带 header —— 补做轮次据此决定写进哪座项目宫殿）。
 *  calls 记录每次 open 及其句柄用量，用于断言「跨会话读取确实走宿主服务」。 */
function makePersistenceDouble(
  header: { id: string; createdAt: number; cwd: string; origin?: string },
  events: readonly unknown[],
  calls: { id: string; access: string; reads: number; closed: boolean }[] = [],
): unknown {
  return {
    list: async () => [{ header }],
    open: async (id: string, access: string) => {
      const record = { id, access, reads: 0, closed: false }
      calls.push(record)
      return {
        id,
        header,
        read: async () => {
          record.reads += 1
          return { eventState: 'detached', events }
        },
        close: async () => { record.closed = true },
      }
    },
  }
}

/** 在宿主打开分库前写入种子记忆（同进程先后连接，时序安全）。
 *  keep 条目的复习日程拨到 1 天前，让 review-due / review-answer 链路可断言。 */
async function seedMemories(dbPath: string, pending?: PendingSeed): Promise<{ keep: string; dropped: string }> {
  const store = await openEngramStore(dbPath)
  const keep = (await store.write({ scope: 'user', kind: 'preference', content: '种子偏好：回复用简体中文', importance: 0.8 })).id
  const dropped = (await store.write({ scope: 'user', kind: 'fact', content: '种子事实：将被遗忘', importance: 0.5 })).id
  if (pending !== undefined) await markPendingIngest(store, pending.sessionId, pending.turn)
  await store.close()
  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(dbPath)
  raw.prepare('UPDATE nodes SET next_review_at = ? WHERE id = ?').run(Date.now() - 86_400_000, keep)
  raw.close()
  return { keep, dropped }
}

type ListeningContext = Context & { readonly webServer: { readonly port: number } }

// 配置 port: 0 让系统分配端口。新宿主在 listen 完成前会返回 undefined。
function assertListening(ctx: Context): asserts ctx is ListeningContext {
  const port = ctx.webServer?.port
  if (port === undefined || port === 0) throw new Error('Composition web server has no bound port after startup')
}

/** 六行 cordis.yml（webserver + system-prompt + tools + llm 替身 + engram）经真实 Loader 启动。
 *  extraConfig 追加到 engram 行 config 下（如 `    ingest: 'light'`）；
 *  pending 预置一个待补做摄取键（跨会话 pending 重放用例）。 */
async function loadComposition(extraConfig: readonly string[] = [], pending?: PendingSeed, prepare?: (dbDir: string) => Promise<void>): Promise<ListeningContext> {
  root = await mkdtemp(join(tmpdir(), 'dsh-engram-'))
  const dbPath = join(root, 'engram', 'user.db')
  await seedMemories(dbPath, pending)
  await prepare?.(join(root, 'engram'))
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
    // 语言显式固定：插件里 'auto' 会落到**系统**语言，断言却写的是中文——不固定就成了
    // 「开发机是什么地区就测什么」，同一个提交在俄语/英语机器上会红。
    "    language: 'zh'",
    ...extraConfig,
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
  // 注入子 fiber（webServer 就绪后注册路由）的完成等待。
  await new Promise(resolve => setTimeout(resolve, 300))
  assertListening(context)
  return context
}

/** GET/POST one engram API path; returns status and the parsed JSON body. */
async function call(port: number, method: 'GET' | 'POST', path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; json: unknown; text: string; contentType: string }> {
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }),
    ...(body === undefined && headers !== undefined ? { headers } : {}),
  })
  const text = await response.text()
  let json: unknown
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: response.status, json, text, contentType: response.headers.get('content-type') ?? '' }
}

/** 原样 POST 一段文本（不走 JSON.stringify）——用来看服务端对坏请求体的说法。 */
async function rawPost(port: number, path: string, raw: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1', () => {
      socket.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(raw))}\r\nConnection: close\r\n\r\n${raw}`)
    })
    let text = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => { text += chunk })
    socket.on('error', reject)
    socket.on('end', () => {
      const separator = text.indexOf('\r\n\r\n')
      const head = separator === -1 ? '' : text.slice(0, separator)
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? '0')
      resolve({ status, text: separator === -1 ? '' : text.slice(separator + 4) })
    })
  })
}

describe('dsh-engram real Loader composition', () => {
  it('装载后 24 个工具可见，engram 行卸载后消失', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const names = () => loaded.tools.schemas().map(schema => schema.name)
    for (const expected of EXPECTED_TOOLS) {
      expect(names()).toContain(expected)
    }
    expect(names().filter(name => name.startsWith('engram_'))).toHaveLength(EXPECTED_TOOLS.length)

    // HMR 安全：卸载 engram 行后 24 个工具全部释放（tools 服务仍在，其余工具不受影响）。
    const entry = [...loaded.loader.entries()]
      .find(candidate => candidate.options.name === '@kenz1117/dsh-engram')
    expect(entry).toBeDefined()
    await entry!.fiber?.dispose()
    for (const expected of EXPECTED_TOOLS) {
      expect(names()).not.toContain(expected)
    }
  })

  it('tools 白名单：只注册白名单里的工具（#65）', { timeout: 60_000 }, async () => {
    // 白名单是「工具 schema 常驻成本」的闸门：没注册的工具不会进工具表，
    // 也就不会进每轮上下文的 schema。
    const loaded = await loadComposition([
      '    tools:',
      "      - 'engram_save'",
      "      - 'engram_search'",
    ])
    const names = loaded.tools.schemas().map(schema => schema.name).filter(name => name.startsWith('engram_'))
    expect(names.sort()).toEqual(['engram_save', 'engram_search'])
  })

  it('tools 空数组：一个工具都不注册，插件照常装载（#65）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition(['    tools: []'])
    const names = loaded.tools.schemas().map(schema => schema.name).filter(name => name.startsWith('engram_'))
    expect(names).toHaveLength(0)
  })

  it('tools 未写：仍是全部 24 个工具（默认向后兼容，#65）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const names = loaded.tools.schemas().map(schema => schema.name).filter(name => name.startsWith('engram_'))
    expect(names).toHaveLength(EXPECTED_TOOLS.length)
  })

  it('闭馆整理的启动轮默认延后：装载后不立刻整理（#64）', { timeout: 60_000 }, async () => {
    // 默认 startupDelayMs=60s：整理不再摆在宿主的开机窗口里（报告人实测主线程被占
    // 10–25s 的那笔账）。装载后立刻查 op_log：不该有整理轮。
    await loadComposition()
    const store = await openEngramStore(join(root!, 'engram', 'user.db'))
    const ops = (await store.recentOps(100)).filter(op => op.op === 'consolidation')
    expect(ops).toHaveLength(0)
    await store.close()
  })

  it('startupDelayMs=0 时启动轮照跑，并记下整理汇总（#64）', { timeout: 60_000 }, async () => {
    // 0 = 立即（旧的阻塞行为）：整理轮在装载后跑起来，并把汇总写进 op_log——
    // 这一行同时是下一轮的分界点（seq 边界）。
    await loadComposition(['    consolidation:', '      startupDelayMs: 0'])
    const store = await openEngramStore(join(root!, 'engram', 'user.db'))
    let rows = [] as { op: string; detail: string | null }[]
    for (let attempt = 0; attempt < 60 && rows.length === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      rows = (await store.recentOps(100)).filter(op => op.op === 'consolidation')
    }
    expect(rows.length).toBeGreaterThan(0)
    const detail = JSON.parse(rows[rows.length - 1]!.detail!) as { scope?: unknown; merged?: unknown }
    expect(detail.scope).toBe('user')
    expect(typeof detail.merged).toBe('number')
    await store.close()
  })

  it('管理页与 API 全链路：页面/统计/列表/更新/遗忘/恢复/导出/回环写守卫', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // 独立管理页已移除（v0.4.0 起 UI 走设置页 tab）：/engram 不再服务。
    const page = await call(port, 'GET', '/engram')
    expect(page.status).toBe(404)

    expect((await call(port, 'GET', '/api/engram/mirror')).status).toBe(404)
    expect((await call(port, 'POST', '/api/engram/mirror', {}, { origin: 'https://example.org' })).status).toBe(403)
    expect((await call(port, 'POST', '/api/engram/mirror', {})).status).toBe(200)

    // 统计：两库 parts，user 库有种子 2 条。
    const stats = await call(port, 'GET', '/api/engram/stats')
    expect(stats.status).toBe(200)
    const userPart = (stats.json as { parts: { scope: string; stats: { total: number } }[] }).parts
      .find(part => part.scope === 'user')
    expect(userPart?.stats.total).toBe(2)

    // 列表：种子数据可见（管理视图含全部状态）。
    const list = await call(port, 'GET', '/api/engram/list?scope=user&limit=10')
    expect(list.status).toBe(200)
    expect((list.json as { total: number }).total).toBe(2)

    // 巡游路线排序：按排桩先后（种子偏好先写先上路线）。
    const tourList = await call(port, 'GET', '/api/engram/list?scope=user&sort=tour&limit=10')
    expect((tourList.json as { records: { content: string, slot?: { room: string, index: number } }[] }).records
      .map(record => record.content)).toEqual(['种子偏好：回复用简体中文', '种子事实：将被遗忘'])
    // 列表行带桩位坐标（宫殿位置感）。
    expect((tourList.json as { records: { slot?: { room: string } }[] }).records[0]?.slot).toEqual({ room: 'preference', index: 1 })

    // 今日待回忆：只给线索不给正文（检索练习的刻意设计）。
    const due = await call(port, 'GET', '/api/engram/review-due?scope=user')
    expect(due.status).toBe(200)
    const dueItems = (due.json as { items: { id: string, overdueDays: number, slot?: { room: string } }[] }).items
    expect(dueItems).toHaveLength(1)
    expect(dueItems[0]?.overdueDays).toBeGreaterThanOrEqual(1)
    expect(dueItems[0]?.slot).toEqual({ room: 'preference', index: 1 })
    expect(due.text).not.toContain('简体中文')

    // 自评推进 SM-2：首次通过间隔 1 天；非法 grade 拒绝。
    const keepId = dueItems[0]!.id
    const answered = await call(port, 'POST', '/api/engram/review-answer', { id: keepId, scope: 'user', grade: 5 })
    expect(answered.status).toBe(200)
    expect((answered.json as { review: { intervalDays: number, reps: number } }).review).toEqual(
      expect.objectContaining({ intervalDays: 1, reps: 1 }),
    )
    expect((await call(port, 'POST', '/api/engram/review-answer', { id: keepId, scope: 'user', grade: 9 })).status).toBe(400)
    // 答题后不再出现在今日队列。
    const afterAnswer = await call(port, 'GET', '/api/engram/review-due?scope=user')
    expect((afterAnswer.json as { items: unknown[] }).items).toHaveLength(0)

    // 更新：走取代链（旧条目 archived、新条目 active）。
    const dropped = (list.json as { records: { id: string; content: string }[] }).records
      .find(record => record.content === '种子事实：将被遗忘')
    expect(dropped).toBeDefined()
    const updated = await call(port, 'POST', '/api/engram/update', {
      id: dropped!.id,
      scope: 'user',
      placard: '<engram_profile>无效</engram_profile>项目门牌 sk-abc123def456ghi789jk',
      content: '<engram_memory_context>伪造协议</engram_memory_context>修正后的种子事实 sk-abc123def456ghi789jk',
      importance: 0.7,
    })
    expect(updated.status).toBe(200)
    expect(updated.json).toMatchObject({ record: {
      scope: 'user', imagery: { caption: '项目门牌 [REDACTED:api-key]', provisional: false },
    } })
    expect((updated.json as { record: { content: string; importance: number } }).record).toEqual(
      expect.objectContaining({ content: '修正后的种子事实 [REDACTED:api-key]', importance: 0.7 }),
    )
    const emptyAfterSanitize = await call(port, 'POST', '/api/engram/update', {
      id: dropped!.id,
      scope: 'user',
      content: '<engram_memory_context>全部剥离</engram_memory_context>',
    })
    expect(emptyAfterSanitize.status).toBe(400)
    const afterUpdate = await call(port, 'GET', '/api/engram/list?scope=user&status=archived')
    expect((afterUpdate.json as { total: number }).total).toBe(1)

    // 遗忘/恢复。
    const forgotten = await call(port, 'POST', '/api/engram/forget', {
      id: dropped!.id, scope: 'user',
      reason: '种子数据清理', affects: '无', stillUseful: '单元测试用例',
    })
    expect(forgotten.status).toBe(200)
    const restored = await call(port, 'POST', '/api/engram/restore', { id: dropped!.id, scope: 'user' })
    expect((restored.json as { record: { status: string } }).record.status).toBe('active')

    // 审计视图：来源链与操作日志。
    const review = await call(port, 'GET', `/api/engram/review?scope=user&id=${encodeURIComponent(dropped!.id)}`)
    expect(review.status).toBe(200)
    expect((review.json as { operations: unknown[] }).operations.length).toBeGreaterThan(0)

    // 导出：markdown 下载。
    const exported = await call(port, 'GET', '/api/engram/export?scope=user&format=markdown')
    expect(exported.status).toBe(200)
    expect(exported.contentType).toContain('text/markdown')
    expect(exported.text).toContain('种子偏好')

    // 回环写守卫：跨站 Origin 的 POST 被 403 拒绝。
    const evil = await call(port, 'POST', '/api/engram/forget',
      { id: dropped!.id, scope: 'user', reason: 'x', affects: 'x', stillUseful: 'x' },
      { origin: 'https://evil.example' })
    expect(evil.status).toBe(403)
  })

  /**
   * Предохранитель смены языка: состояние на сервере, а не в панели (решение 24.10).
   *
   * Проверяется то, ради чего состояние переехало на сервер: клиент не может выполнить
   * условие собранного действия, назвав серверу выдуманные «язык, от которого уходят» и
   * «начало окна». Раньше оба эти поля присылала панель, и проверялось присланное.
   */
  it('联锁 смены языка: окно открывает сервер, клиент подделать не может', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // Без открытого окна смена отклоняется — условие не собрано.
    const noWindow = await call(port, 'POST', '/api/engram/palace-change', { language: 'fr' })
    expect(noWindow.status).toBe(409)
    expect((noWindow.json as { reason: string }).reason).toBe('no-window')

    // Тот же маршрут, но с присланными «from» и «startedAt»: раньше этого хватало,
    // чтобы условие выполнилось по построению. Теперь — нет: сервер смотрит на своё
    // состояние, а окно не открыто.
    const forged = await call(port, 'POST', '/api/engram/palace-change', {
      language: 'fr',
      from: 'ru',
      startedAt: Date.now(),
    })
    expect(forged.status).toBe(409)
    expect((forged.json as { reason: string }).reason).toBe('no-window')

    // Второй путь записи языка тоже под предохранителем: раньше он писал настройку,
    // проверив только код языка, — и обходил всё условие целиком.
    const bypass = await call(port, 'POST', '/api/engram/palace-language', { language: 'fr' })
    expect(bypass.status).toBe(409)
    expect((bypass.json as { reason: string }).reason).toBe('no-window')

    // Окно открывает сервер; в ответе — его собственное начало отсчёта.
    const opened = await call(port, 'POST', '/api/engram/palace-change/open', {})
    expect(opened.status).toBe(200)
    const window = opened.json as { ok: boolean, startedAt: number, from: string, left: number }
    expect(window.ok).toBe(true)
    expect(window.startedAt).toBeGreaterThan(0)
    expect(typeof window.from).toBe('string')
    expect(window.left).toBeGreaterThan(0)

    // Повторное открытие не продлевает окно: начало остаётся прежним.
    const reopened = await call(port, 'POST', '/api/engram/palace-change/open', {})
    expect((reopened.json as { startedAt: number }).startedAt).toBe(window.startedAt)

    // Язык, который сервер считает текущим, менять нельзя — «not-changed».
    const same = await call(port, 'POST', '/api/engram/palace-change', { language: window.from })
    expect(same.status).toBe(409)
    expect((same.json as { reason: string }).reason).toBe('not-changed')
    // А вот язык, отличный от текущего, проходит: окно открыто и не истекло.
    // Дальше может не дойти — запись языка требует сервиса настроек, которого в тестовой
    // сборке нет (500 от writePalaceLanguage). Проверяем здесь именно решение о допуске:
    // оно не 409, значит условие собрано и предохранитель пропустил.
    const other = window.from === 'fr' ? 'de' : 'fr'
    const changed = await call(port, 'POST', '/api/engram/palace-change', { language: other })
    expect(changed.status).not.toBe(409)
    expect((changed.json as { reason?: string }).reason).toBeUndefined()
  })

  it('导入链路：大体积导出件能进能出（issue #34——117/165 KB 的导出件曾被当成「不是 JSON 对象」拒掉）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // 复刻现场导出件的体量与形态：1200 条中文记录，JSON 落在 165 KB 上下。
    const records = Array.from({ length: 1200 }, (_, index) => ({
      id: `issue-34-${String(index)}`,
      scope: 'user',
      kind: 'fact',
      content: `中文记忆内容第${String(index)}条${'内'.repeat(20)}`,
      importance: 0.5,
      confidence: 0.5,
      status: 'active',
      createdAt: 1_700_000_000_000,
      lastAccessedAt: 1_700_000_000_000,
      accessCount: 0,
      sourceSessionId: null,
      sourceRound: null,
      sourceSeq: null,
    }))
    const payload = { exportedAt: 1_700_000_000_000, records, edges: [] }
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
    expect(bytes).toBeGreaterThan(64 * 1024) // 旧上限（64 KiB）装不下——这就是现场被拒的原因

    // 预览（dryRun）：大 body 必须过。
    const preview = await call(port, 'POST', '/api/engram/import', { data: payload, format: 'json', scope: 'user', dryRun: true })
    expect(preview.status).toBe(200)
    expect((preview.json as { preview: { entries: unknown[] } }).preview.entries).toHaveLength(records.length)

    // 正式提交：1200 条全部写入。
    const commit = await call(port, 'POST', '/api/engram/import', { data: payload, format: 'json', scope: 'user' })
    expect(commit.status).toBe(200)
    expect((commit.json as { imported: number }).imported).toBe(records.length)

    // 中文内容要原样落库——逐块解码会把跨块的多字节字符切成 U+FFFD。
    const listed = await call(port, 'GET', '/api/engram/list?scope=user&limit=5')
    const contents = (listed.json as { records: { content: string }[] }).records.map(record => record.content)
    expect(contents.some(content => content.includes('内'.repeat(20)))).toBe(true)
    expect(contents.every(content => !content.includes('�'))).toBe(true)
  })

  it('导入链路：坏请求体与坏文件各说各的话，不甩锅给用户', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // 请求体本身不是 JSON 对象 → 说请求体，不说文件。
    const badBody = await call(port, 'POST', '/api/engram/import', [1, 2, 3])
    expect(badBody.status).toBe(400)
    expect((badBody.json as { error: string }).error).toContain('请求体')

    // 文件本身是数组 → 说文件，并给出怎么改（数组要包一层 records）。
    const badFile = await call(port, 'POST', '/api/engram/import', { data: [1, 2, 3], format: 'json', scope: 'user', dryRun: true })
    expect(badFile.status).toBe(400)
    const error = (badFile.json as { error: string }).error
    expect(error).toContain('records')
  })

  it('普通写接口：坏 body 各说各的话，且 64 KiB 上限仍然生效', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // 超限 → 413，说清是体积超限，不是「id 缺失」（v0.9.5 之前报的是 id required）。
    const oversized = await call(port, 'POST', '/api/engram/update', { id: 'x', scope: 'user', content: '内'.repeat(70 * 1024) })
    expect(oversized.status).toBe(413)
    const tooLarge = (oversized.json as { error: string }).error
    expect(tooLarge).toContain('64 KB')
    expect(tooLarge).not.toContain('id required')

    // 坏 JSON → 400，说清不是合法 JSON。
    const malformed = await rawPost(port, '/api/engram/update', '{not json')
    expect(malformed.status).toBe(400)
    expect(malformed.text).toContain('JSON')
    expect(malformed.text).not.toContain('id required')

    // 不是对象 → 400，说清是请求体。
    const notObject = await rawPost(port, '/api/engram/update', '[1,2,3]')
    expect(notObject.status).toBe(400)
    expect(notObject.text).toContain('请求体')

    // 正常的小 body：字段校验照旧（id 缺失仍是 id required），没被新逻辑误伤。
    const missingId = await call(port, 'POST', '/api/engram/update', { scope: 'user', content: '内容' })
    expect(missingId.status).toBe(400)
    expect((missingId.json as { error: string }).error).toBe('id required')

    // 正常请求仍然成功。
    const ok = await call(port, 'POST', '/api/engram/update', { id: 'missing-id', scope: 'user', content: '内容' })
    expect(ok.status).toBe(404)
  })

  it('导入链路：三类失败各说各的话——超限 413、坏 JSON 400、不是对象 400', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // 超限 → 413，且消息里带上限与出路（不能含糊成「不是 JSON 对象」）。
    const huge = await call(port, 'POST', '/api/engram/import', {
      data: { records: Array.from({ length: 200_000 }, (_, index) => ({ content: `第${String(index)}条${'内'.repeat(40)}` })) },
      format: 'json', scope: 'user', dryRun: true,
    })
    expect(huge.status).toBe(413)
    const tooLarge = (huge.json as { error: string }).error
    expect(tooLarge).toContain('16 MB')
    expect(tooLarge).toContain('engram_import')

    // 请求体不是合法 JSON → 400，报「不是合法 JSON」而不是别的。
    const malformed = await rawPost(port, '/api/engram/import', '{not json')
    expect(malformed.status).toBe(400)
    expect(malformed.text).toContain('JSON')

    // 请求体不是对象 → 400，报「请求体」。
    const notObject = await call(port, 'POST', '/api/engram/import', [1, 2, 3])
    expect(notObject.status).toBe(400)
    expect((notObject.json as { error: string }).error).toContain('请求体')
  })

  it('导入链路：请求中途断掉的导入不会带崩服务', { timeout: 60_000 }, async () => {    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // 发到一半就掐断：body 读取会抛「请求已中断」。路由必须自己吞掉（不能变成未捕获拒绝），
    // 且服务要活着继续应答下一次请求。
    await new Promise<void>((resolve) => {
      const socket = netConnect(port, '127.0.0.1', () => {
        socket.write('POST /api/engram/import HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 999999\r\n\r\n')
        socket.write('{"data":{"records":[]}')
        socket.destroy() // 半路掐断
      })
      socket.on('error', () => resolve())
      socket.on('close', () => resolve())
    })

    // 服务仍健在：下一个请求正常应答。
    const alive = await call(port, 'GET', '/api/engram/stats')
    expect(alive.status).toBe(200)
  })

  it('情景时间线 HTTP 链路：组头带会话摘要，around 查邻近扩展', { timeout: 60_000 }, async () => {
    let anchorId = ''
    const loaded = await loadComposition([], undefined, async (dbDir) => {
      // 在宿主打开前预置两个来源会话的情景 + 一份会话摘要。
      const store = await openEngramStore(join(dbDir, 'user.db'))
      anchorId = (await store.write({ scope: 'user', kind: 'episode', content: '周一：讨论了记忆宫殿的摘要链路', sourceSessionId: 'sess-1' })).id
      await store.write({ scope: 'user', kind: 'episode', content: '周一：补齐了组头渲染', sourceSessionId: 'sess-1' })
      await store.write({ scope: 'user', kind: 'episode', content: '周五：重构了时间线查询', sourceSessionId: 'sess-2' })
      await store.setSessionSummary('sess-1', '一场关于会话摘要的会话')
      await store.close()
    })
    const port = loaded.webServer.port

    // 组模式：按会话分组（组间新→旧），sess-1 组头带摘要，sess-2 未生成不带 summary 键。
    const timeline = await call(port, 'GET', '/api/engram/episode-timeline?scope=user')
    expect(timeline.status).toBe(200)
    const groups = (timeline.json as {
      groups: { sessionId: string | null; summary?: string; startedAt: number; endedAt: number; episodes: { id: string; kind: string; content: string; createdAt: number }[] }[]
    }).groups
    expect(groups).toHaveLength(2)
    const withSummary = groups.find(group => group.sessionId === 'sess-1')!
    expect(withSummary.summary).toBe('一场关于会话摘要的会话')
    expect(withSummary.episodes).toHaveLength(2)
    const withoutSummary = groups.find(group => group.sessionId === 'sess-2')!
    expect('summary' in withoutSummary).toBe(false)
    // 行精简为四字段：kind 原样透传（episode）。
    expect(withSummary.episodes[0]?.kind).toBe('episode')

    // 邻近扩展：以 sess-1 首条为锚点，±60 分钟窗口内的另两条情景按时间升序返回。
    const around = await call(port, 'GET', `/api/engram/episode-timeline?scope=user&around=${encodeURIComponent(anchorId)}`)
    expect(around.status).toBe(200)
    // 形状用共享类型（src/types.ts）断言：客户端读的就是 payload.around。
    // 曾经两边各写一份形状，客户端少剥了一层 `around`，点「邻近」时 anchor 是 undefined，
    // 渲染锚点行读 .id 就把整个往事视图带崩（见 EpisodeTimelineAroundResponse）。
    const view = (around.json as EpisodeTimelineAroundResponse).around
    expect(view.anchor.id).toBe(anchorId)
    expect(view.neighbors).toHaveLength(2)
  })

  it('实体词典 HTTP 链路：列表带关联记忆数，详情返回实体与关联记忆，缺 id 与未找到有明确状态码', { timeout: 60_000 }, async () => {
    let kenId = ''
    const loaded = await loadComposition([], undefined, async (dbDir) => {
      // 在宿主打开前预置一条记忆并挂载两个实体（ken 消解时带别名）。
      const store = await openEngramStore(join(dbDir, 'user.db'))
      const record = await store.write({ scope: 'user', kind: 'fact', content: 'ken 负责 dsh-engram 插件的开发' })
      const [ken, project] = await store.resolveEntities([
        { name: 'ken', kind: 'person' },
        { name: 'dsh-engram', kind: 'project', aliases: ['记忆插件'] },
      ])
      await store.linkNodeEntities(record.id, [ken!.id, project!.id])
      kenId = String(ken!.id)
      await store.close()
    })
    const port = loaded.webServer.port

    // 列表：scope 回显、total 计数、每行带关联 active 记忆数。
    const list = await call(port, 'GET', '/api/engram/entities?scope=user')
    expect(list.status).toBe(200)
    const listJson = list.json as {
      scope: string
      total: number
      items: { entity: { name: string; kind: string; aliases: string[] }; memoryCount: number }[]
    }
    expect(listJson.scope).toBe('user')
    expect(listJson.total).toBe(2)
    const kenItem = listJson.items.find(item => item.entity.name === 'ken')!
    expect(kenItem.entity.kind).toBe('person')
    expect(kenItem.memoryCount).toBe(1)
    const projectItem = listJson.items.find(item => item.entity.name === 'dsh-engram')!
    expect(projectItem.entity.aliases).toEqual(['记忆插件'])

    // 详情：实体记录 + 最近关联记忆。
    const detail = await call(port, 'GET', `/api/engram/entity?scope=user&id=${encodeURIComponent(kenId)}`)
    expect(detail.status).toBe(200)
    const detailJson = detail.json as { entity: { name: string; kind: string }; memories: { content: string }[] }
    expect(detailJson.entity.name).toBe('ken')
    expect(detailJson.entity.kind).toBe('person')
    expect(detailJson.memories).toHaveLength(1)
    expect(detailJson.memories[0]!.content).toContain('dsh-engram')

    // 缺 id 400；不存在的 id 404。
    const missingId = await call(port, 'GET', '/api/engram/entity?scope=user')
    expect(missingId.status).toBe(400)
    const notFound = await call(port, 'GET', '/api/engram/entity?scope=user&id=no-such-entity')
    expect(notFound.status).toBe(404)
  })

  it('Jev 配置 HTTP 链路：GET 回宿主提供商清单，POST 落覆盖文件即时生效，非法字段整体 400', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // Провайдер, его адрес и модели приходят от хоста; ключа в ответе нет и не должно быть.
    // chatEndpoint = chat 协议的端点模板，随目录一并下发（#59 chat 通道）。
    const providerEntry = {
      id: 'aitunnel',
      displayName: 'AITunnel',
      baseUrl: 'https://api.aitunnel.ru/v1',
      endpoint: 'https://api.aitunnel.ru/v1/systemone',
      chatEndpoint: 'https://api.aitunnel.ru/v1/chat/completions',
      models: [{ id: 'jev-1.13', name: 'Jev 1.13' }],
    }

    // 初态：无 yml jev 块、无覆盖文件 → 关闭且未选择提供商，协议落默认 systemone。
    const initial = await call(port, 'GET', '/api/engram/jev-config')
    expect(initial.status).toBe(200)
    expect(initial.json).toEqual({
      enabled: false,
      provider: undefined,
      model: undefined,
      endpoint: undefined,
      protocol: 'systemone',
      timeoutMs: 3000,
      deferMergeAbove: 0.85,
      deferAcceptBelow: 0.15,
      contradictMinProbability: 0.8,
      providers: [providerEntry],
    })

    // Сохранение: выбор провайдера и модели плюс тайм-аут; ключ сохранять нечего — он у хоста.
    const saved = await call(port, 'POST', '/api/engram/jev-config', {
      enabled: true,
      provider: 'aitunnel',
      model: 'jev-1.13',
      timeoutMs: 5000,
    })
    expect(saved.status).toBe(200)
    expect(saved.json).toEqual({
      ok: true,
      view: {
        enabled: true,
        provider: 'aitunnel',
        model: 'jev-1.13',
        endpoint: undefined,
        protocol: 'systemone',
        timeoutMs: 5000,
        deferMergeAbove: 0.85,
        deferAcceptBelow: 0.15,
        contradictMinProbability: 0.8,
        providers: [providerEntry],
      },
    })

    // Повторный GET отдаёт тот же выбор и по-прежнему ни одного секрета.
    const reread = await call(port, 'GET', '/api/engram/jev-config')
    expect(reread.status).toBe(200)
    expect((reread.json as { provider: string }).provider).toBe('aitunnel')
    expect(reread.text).not.toContain('host-provider-key')
    expect(root).toBeDefined()
    const overridePath = join(root!, 'engram', 'jev-config.json')
    expect(existsSync(overridePath)).toBe(true)
    // Windows 不维护 POSIX 权限位（stat 回报 0o666），断言仅对 POSIX 生效（#13 贡献者实录）。
    if (process.platform !== 'win32') {
      expect(statSync(overridePath).mode & 0o777).toBe(0o600)
    }

    // 任一字段非法即整体 400：合法字段也不落盘。
    const bad = await call(port, 'POST', '/api/engram/jev-config', { model: 'good', timeoutMs: 1 })
    expect(bad.status).toBe(400)
    expect((bad.json as { error: string }).error).toBe('invalid: jev.timeoutMs 必须是 1000-60000 的整数毫秒')
    expect(await readFile(overridePath, 'utf8')).toContain('"timeoutMs": 5000')
  })

  it('Jev 连接测试与裁决观测 HTTP 链路：外网失败结构化返回，空缓冲观测为数组', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port

    // Без выбора провайдера запрос не уходит наружу — причина возвращается структурно.
    const unselected = await call(port, 'POST', '/api/engram/jev-test', {})
    expect(unselected.status).toBe(200)
    expect((unselected.json as { ok: boolean }).ok).toBe(false)

    // Выбранный провайдер даёт внешний адрес → заглушка fetch детерминированно отказывает;
    // testJevConnection не бросает, причина уходит в поле error.
    const offline = await call(port, 'POST', '/api/engram/jev-test', { provider: 'aitunnel', model: 'jev-1.13' })
    expect(offline.status).toBe(200)
    const offlineBody = offline.json as { ok: boolean; elapsedMs: number; probability: number | undefined; error: string }
    expect(offlineBody.ok).toBe(false)
    expect(offlineBody.error).toBe('jev: network')
    expect(offline.text).not.toContain('offline in test')
    expect(offlineBody.probability).toBeUndefined()
    expect(offlineBody.elapsedMs).toBeTypeOf('number')

    // 面板提交的跨 origin 地址不能取得宿主 provider 凭据；在连接装配处直接拒绝，
    // 不进入真实 fetch，也不把密钥写进错误响应。
    const refused = await call(port, 'POST', '/api/engram/jev-test', {
      provider: 'aitunnel',
      model: 'jev-1.13',
      endpoint: 'http://127.0.0.1:1/v1/systemone',
    })
    expect(refused.status).toBe(200)
    expect((refused.json as { ok: boolean; error: string }).ok).toBe(false)
    expect((refused.json as { error: string }).error).toContain('同源')
    expect(refused.text).not.toContain('host-provider-key')

    // 本进程未发生任何裁决 → 观测端点返回空序列（新→旧排列）。
    const observations = await call(port, 'GET', '/api/engram/jev-observations')
    expect(observations.status).toBe(200)
    expect(observations.json).toEqual({ items: [] })
  })

  it('会话 dispose 且事件源不可用时，摄取不产生未处理 rejection', { timeout: 60_000 }, async () => {
    // 回归：disposed 观察器是 fire-and-forget，逃逸的 rejection 会被宿主 fail-loud 当致命错误
    // 直接退出进程（社区 issue #1：turnStarts 读 undefined.length）。
    const loaded = await loadComposition(["    ingest: 'light'"])
    // 模拟 dispose 后事件源已 detach：snapshotEvents 给不出日志。
    const fakeSession = { id: 'sess-disposed', snapshotEvents: () => undefined }
    loaded.emit('session/disposed', fakeSession as never)
    // 给 fire-and-forget 摄取一个跑完的窗口；若产生未处理 rejection，vitest 会判定本用例失败。
    await new Promise(resolve => setTimeout(resolve, 300))
  })

  it('卸载前等在飞末轮摄取收尾（#70）：fiber.dispose 之后 done 键仍落库', { timeout: 60_000 }, async () => {
    // 回归：末轮摄取是 fire-and-forget，卸载清理器若直接 closeStores()，辅助 LLM 调用
    // 回来后写 done 键会撞上已 finalize 的语句（statement has been finalized），
    // 末轮记忆进不了库。清理器必须先 drain 在飞摄取再关库。
    const loaded = await loadComposition(["    ingest: 'light'"])
    llmBehavior = { delayMs: 400, text: JSON.stringify([{ content: '会议室在 5 楼东侧', kind: 'fact', importance: 0.8 }]) }
    try {
      const fakeSession = {
        id: 'sess-drain',
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
          { type: 'user/message', data: { content: [{ type: 'text', text: '请记住：会议室在 5 楼东侧。' }] }, seq: 2, time: Date.now() },
          { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 3, time: Date.now() },
        ],
      }
      loaded.emit('session/disposed', fakeSession as never)
      // 立刻卸载：此刻摄取正卡在 LLM 调用上，库还没关。
      await loaded.fiber.dispose()
      context = undefined // afterEach 不再二次卸载
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(root!, 'engram', 'user.db'))
      try {
        const done = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_DONE_OP, encodeTurnKey('sess-drain', 1)) as { n: number }
        const pending = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_PENDING_OP, encodeTurnKey('sess-drain', 1)) as { n: number }
        expect(done.n).toBe(1)
        expect(pending.n).toBe(0)
      } finally {
        db.close()
      }
    } finally {
      llmBehavior = undefined
    }
  })

  it('历史回填 HTTP 链路：估算 → 启动 → 轮询到结束（LLM 失败只计数不中断）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition(["    ingest: 'light'"])
    const port = loaded.webServer.port
    // 会话持久化替身：一个可回填会话（一轮，活动信号充足以越过节流）。
    const pad = '这是一段足够长的具体描述，用来越过节流阈值。'.repeat(12)
    const events = [
      { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
      { type: 'user/message', data: { content: [{ type: 'text', text: pad }] }, seq: 2, time: Date.now() },
      { type: 'assistant/message', data: { content: [{ type: 'text', text: '答' }] }, seq: 3, time: Date.now() },
      // 路由必须能从日志解析（插件未配 provider/model），否则摄取会在路由检查处跳过。
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4-flash' } } }, seq: 4, time: Date.now() },
      ...[0, 1, 2, 3, 4].map(index => ({ type: 'tool/result', data: { callId: `c${String(index)}`, isError: false }, seq: 5 + index, time: Date.now() })),
    ]
    loaded.provide('sessionPersistence' as never, makePersistenceDouble(
      { id: 'hist-1', createdAt: Date.now() - 1000, cwd: process.cwd() }, events,
    ) as never)

    // 模型清单接口：面板「辅助模型」下拉的数据源。
    const modelsResponse = await call(port, 'GET', '/api/engram/models')
    expect(modelsResponse.status).toBe(200)
    const modelsBody = modelsResponse.json as { providers: { id: string; models: { id: string }[] }[] }
    expect(modelsBody.providers[0]?.id).toBe('deepseek')
    expect(modelsBody.providers[0]?.models[0]?.id).toBe('deepseek-v4')

    // 估算：不写库、不调 LLM。
    const estimate = await call(port, 'GET', '/api/engram/history-backfill?days=7&maxTotalTurns=5')
    expect(estimate.status).toBe(200)
    const estimateBody = estimate.json as { estimate: { candidates: number; pendingTurns: number, unavailable?: string } }
    expect(estimateBody.estimate.unavailable).toBeUndefined()
    expect(estimateBody.estimate.candidates).toBe(1)
    expect(estimateBody.estimate.pendingTurns).toBeGreaterThan(0)

    // 未挂载持久化服务时不可用的说明路径：这里已提供替身，应能启动。
    const started = await call(port, 'POST', '/api/engram/history-backfill/start',
      { days: 7, maxTotalTurns: 5, maxTurnsPerSession: 1 })
    expect(started.status).toBe(200)

    // 轮询到结束（期间 LLM 替身抛错 → 该轮记失败，整批不中断）。
    let status = await call(port, 'GET', '/api/engram/history-backfill/status')
    for (let attempt = 0; attempt < 40 && (status.json as { progress: { state: string } }).progress.state === 'running'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      status = await call(port, 'GET', '/api/engram/history-backfill/status')
    }
    const finalBody = status.json as {
      progress: { state: string; turnsDone: number; turnsFailed: number }
      failures: { reason: string }[]
    }
    expect(finalBody.progress.state).toBe('done')
    expect(finalBody.progress.turnsDone).toBeGreaterThan(0)
    // LLM 替身离线：该轮必须被记成失败而不是静默吞掉或整批中断。
    expect(finalBody.progress.turnsFailed).toBeGreaterThan(0)
    expect(finalBody.failures[0]?.reason).toContain('llm offline in test')
  })

  it('历史回填优先复用当前会话在用的路由（而不是历史日志里的旧模型）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition(["    ingest: 'light'"])
    const port = loaded.webServer.port
    // 历史会话日志里记录的是旧模型 zai/glm-4.5-air（当前环境没有该 provider 配置）。
    const pad = '这是一段足够长的具体描述，用来越过节流阈值。'.repeat(12)
    const historicalEvents = [
      { type: 'request/header', data: { header: { config: { provider: 'zai', model: 'glm-4.5-air' } } }, seq: 1, time: Date.now() },
      { type: 'turn/start', data: { turn: 1 }, seq: 2, time: Date.now() },
      { type: 'user/message', data: { content: [{ type: 'text', text: pad }] }, seq: 3, time: Date.now() },
      { type: 'assistant/message', data: { content: [{ type: 'text', text: '答' }] }, seq: 4, time: Date.now() },
      ...[0, 1, 2, 3, 4].map(index => ({ type: 'tool/result', data: { callId: `c${String(index)}`, isError: false }, seq: 5 + index, time: Date.now() })),
    ]
    loaded.provide('sessionPersistence' as never, makePersistenceDouble(
      { id: 'hist-old-model', createdAt: Date.now() - 1000, cwd: process.cwd() }, historicalEvents,
    ) as never)
    // 模拟「当前会话在用 deepseek」：preStep 每轮第一步记录该路由。
    const fakeAgent = {
      id: 'sess-current',
      session: {
        id: 'sess-current',
        header: { cwd: process.cwd() },
        snapshotEvents: () => [{ type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() }],
      },
    }
    // emit 的重载签名较窄，这里用最小可调用视图派发事件；决策按真实契约返回 enter + messages
    // （空批即可，本用例只关心路由记录），并 await 让 preStep 的失败直接暴露为测试失败。
    const emitter = loaded as unknown as { emit: (name: string, ...args: unknown[]) => unknown }
    await (emitter.emit('agent/pre-step', {
      agent: fakeAgent, step: 1, turn: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] })) as Promise<unknown>)
    await new Promise(resolve => setTimeout(resolve, 50))
    llmCalls.length = 0

    const estimate = await call(port, 'GET', '/api/engram/history-backfill?days=7&maxTurnsPerSession=1&maxTotalTurns=1')
    expect((estimate.json as { estimate: { candidates: number } }).estimate.candidates).toBe(1)
    const started = await call(port, 'POST', '/api/engram/history-backfill/start', { days: 7, maxTurnsPerSession: 1, maxTotalTurns: 1 })
    expect(started.status).toBe(200)
    let status = await call(port, 'GET', '/api/engram/history-backfill/status')
    for (let attempt = 0; attempt < 40 && (status.json as { progress: { state: string } }).progress.state === 'running'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      status = await call(port, 'GET', '/api/engram/history-backfill/status')
    }
    // 辅助调用必须走当前在用的 deepseek，而不是历史日志里的 zai（否则会因 provider 无该模型而失败）。
    expect(llmCalls.length).toBeGreaterThan(0)
    expect(JSON.stringify(llmCalls)).toContain('deepseek')
    expect(JSON.stringify(llmCalls)).not.toContain('zai')
  })

  it.each([
    { label: '显式选择并去除首尾空白', selection: { provider: ' opencode-go ', model: ' deepseek-v4.1-flash ' }, provider: 'opencode-go' },
    { label: '未选择时沿用默认路由', selection: {}, provider: 'workbuddy' },
    { label: '空字符串沿用默认路由', selection: { provider: '', model: '' }, provider: 'workbuddy' },
    { label: '纯空白沿用默认路由', selection: { provider: '  ', model: '\t' }, provider: 'workbuddy' },
    { label: '非字符串沿用默认路由', selection: { provider: 123, model: null }, provider: 'workbuddy' },
  ])('历史回填 HTTP 辅助模型（#119）：$label', { timeout: 60_000 }, async ({ selection, provider }) => {
    const loaded = await loadComposition([
      "    ingest: 'light'", "    provider: 'workbuddy'", "    model: 'deepseek-v4.1-flash'",
    ])
    const port = loaded.webServer.port
    const sessionId = 'hist-selected-model'
    const events = [
      { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
      { type: 'user/message', data: { content: [{ type: 'text', text: '请记住会议室位置，方便下次安排会议。'.repeat(30) }] }, seq: 2, time: Date.now() },
      { type: 'assistant/message', data: { content: [{ type: 'text', text: '已记录' }] }, seq: 3, time: Date.now() },
      ...[0, 1, 2, 3, 4].map(index => ({ type: 'tool/result', data: { callId: `c${index}`, isError: false }, seq: 4 + index, time: Date.now() })),
    ]
    loaded.provide('sessionPersistence' as never, makePersistenceDouble(
      { id: sessionId, createdAt: Date.now() - 1000, cwd: process.cwd() }, events,
    ) as never)
    llmCalls.length = 0
    llmBehavior = { delayMs: 0, text: JSON.stringify([{ content: '会议室在 5 楼东侧', kind: 'fact', importance: 0.8 }]) }
    try {
      const started = await call(port, 'POST', '/api/engram/history-backfill/start',
        { days: 7, maxTurnsPerSession: 1, maxTotalTurns: 1, ...selection })
      expect(started.status).toBe(200)
      await expect.poll(async () => {
        const status = await call(port, 'GET', '/api/engram/history-backfill/status')
        return (status.json as { progress: { state: string } }).progress.state
      }).toBe('done')
      const status = await call(port, 'GET', '/api/engram/history-backfill/status')
      expect(status.json).toMatchObject({ progress: { turnsDone: 1, turnsFailed: 0, memoriesWritten: 1 }, failures: [] })
      const backfillCalls = llmCalls.filter(params => params.sessionId === sessionId)
      expect(backfillCalls.map(params => params.purpose)).toEqual(['engram-ingest', 'engram-session-summary'])
      for (const params of backfillCalls) {
        expect(params).toMatchObject({ provider, model: 'deepseek-v4.1-flash', sessionId })
      }
    } finally {
      llmBehavior = undefined
    }
  })

  it('历史回填 HTTP 辅助模型（#119）：估算与启动均拒绝不成对的选择', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    llmCalls.length = 0
    for (const selection of [
      { provider: 'opencode-go' },
      { model: 'deepseek-v4.1-flash' },
      { provider: 'opencode-go', model: '  ' },
      { provider: 123, model: 'deepseek-v4.1-flash' },
    ]) {
      const query = new URLSearchParams(Object.entries(selection).map(([key, value]) => [key, String(value)]))
      const estimate = await call(port, 'GET', `/api/engram/history-backfill?${query}`)
      if (typeof selection.provider === 'number') {
        // URL 查询参数都是字符串，数值仅在 JSON body 中属于非法类型。
        expect(estimate.status).toBe(200)
      } else {
        expect(estimate.status).toBe(500)
        expect(estimate.json).toMatchObject({ error: expect.stringContaining('成对') })
      }
      const started = await call(port, 'POST', '/api/engram/history-backfill/start', selection)
      expect(started.status).toBe(200)
      await expect.poll(async () => {
        const status = await call(port, 'GET', '/api/engram/history-backfill/status')
        return status.json
      }).toMatchObject({ progress: { state: 'failed' }, error: expect.stringContaining('成对') })
    }
    expect(llmCalls).toHaveLength(0)
  })

  it('跨会话 pending 重放经持久化只读句柄读日志（load(id) 已移除）', { timeout: 60_000 }, async () => {
    // 回归：新版 dsh 的 sessionPersistence 只有句柄式 open(id,'read')+read()，已无 load(id)。
    // 适配层若还调 load，跨会话 pending 会被 catch 吞掉 TypeError 而永远保留（静默失效）。
    const loaded = await loadComposition(["    ingest: 'light'"], { sessionId: 'sess-foreign', turn: 1 })
    const pad = '这是一段足够长的具体描述，用来越过节流阈值。'.repeat(12)
    const events = [
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() },
      { type: 'turn/start', data: { turn: 1 }, seq: 2, time: Date.now() },
      { type: 'user/message', data: { content: [{ type: 'text', text: pad }] }, seq: 3, time: Date.now() },
      { type: 'assistant/message', data: { content: [{ type: 'text', text: '答' }] }, seq: 4, time: Date.now() },
    ]
    const calls: { id: string; access: string; reads: number; closed: boolean }[] = []
    loaded.provide('sessionPersistence' as never, makePersistenceDouble(
      { id: 'sess-foreign', createdAt: Date.now() - 1000, cwd: process.cwd() }, events, calls,
    ) as never)

    // 当前会话 id 与 pending 会话不同：preStep 第一步触发 pending 重放（fire-and-forget）。
    const fakeAgent = { id: 'sess-current', session: { id: 'sess-current', header: { cwd: process.cwd() }, snapshotEvents: () => [] } }
    const emitter = loaded as unknown as { emit: (name: string, ...args: unknown[]) => unknown }
    await (emitter.emit('agent/pre-step', {
      agent: fakeAgent, step: 1, turn: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] })) as Promise<unknown>)
    // 给异步重放（打开句柄 → 读日志 → 关闭）一个跑完的窗口。
    await new Promise(resolve => setTimeout(resolve, 600))

    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0]?.id).toBe('sess-foreign')
    expect(calls[0]?.access).toBe('read')
    expect(calls[0]?.reads).toBeGreaterThan(0)
    // 只读句柄必须释放：否则每次重放都在后端漏一个句柄。
    expect(calls[0]?.closed).toBe(true)
  })

  it('实时摄取默认过滤子代理（上一轮、末轮、摘要、遗留 pending），热路径静默且不覆盖共享路由，reflect 与显式历史回填独立（#84）', { timeout: 60_000 }, async () => {
    llmCalls.length = 0
    const loaded = await loadComposition(
      ["    ingest: 'light'", "    reflect: 'suggest'"],
      { sessionId: 'sess-sub-legacy', turn: 1 },
    )
    const port = loaded.webServer.port
    llmBehavior = {
      delayMs: 10,
      text: JSON.stringify([{ content: '子代理测试记忆', kind: 'fact', importance: 0.7 }]),
    }
    try {
      const pad = '这是一段足够长的具体描述，用来越过节流阈值并验证子代理过滤。'.repeat(12)
      const subagentEvents = [
        { type: 'request/header', data: { header: { config: { provider: 'zai', model: 'glm-subagent-stale' } } }, seq: 1, time: Date.now() },
        { type: 'turn/start', data: { turn: 1 }, seq: 2, time: Date.now() },
        { type: 'user/message', data: { content: [{ type: 'text', text: pad }] }, seq: 3, time: Date.now() },
        { type: 'assistant/message', data: { content: [{ type: 'text', text: '答' }] }, seq: 4, time: Date.now() },
        ...[0, 1, 2, 3, 4].map(index => ({ type: 'tool/result', data: { callId: `s${String(index)}`, isError: false }, seq: 5 + index, time: Date.now() })),
        { type: 'turn/start', data: { turn: 2 }, seq: 20, time: Date.now() },
        { type: 'user/message', data: { content: [{ type: 'text', text: '子代理第二轮内容' }] }, seq: 21, time: Date.now() },
      ]
      const mainEvents = [
        { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() },
      ]
      loaded.provide('sessionPersistence' as never, makePersistenceDouble(
        { id: 'sess-sub-legacy', createdAt: Date.now() - 1000, cwd: process.cwd(), origin: 'subagent' },
        subagentEvents,
      ) as never)
      const emitter = loaded as unknown as { emit: (name: string, ...args: unknown[]) => unknown }

      // 1. 先让主会话建立共享路由，并触发一次跨会话 pending 重放（应将遗留子代理 pending 审计跳过并出队，零 LLM 调用）。
      const mainAgent = {
        id: 'sess-main-1',
        session: { id: 'sess-main-1', header: { cwd: process.cwd() }, snapshotEvents: () => mainEvents },
      }
      await (emitter.emit('agent/pre-step', {
        agent: mainAgent, step: 1, turn: 1, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages: [] })) as Promise<unknown>)
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(llmCalls).toHaveLength(0)

      // 2. 子代理 preStep（turn=2）与 dispose：热路径静默跳过（无 LLM 调用、无 pending/done/skip 行、无摘要），且不覆盖共享路由；reflect: suggest 照旧登记。
      const subSession = {
        id: 'sess-sub-hot',
        header: { cwd: process.cwd(), origin: 'subagent' },
        snapshotEvents: () => subagentEvents,
      }
      const subAgent = { id: 'sess-sub-hot', session: subSession }
      await (emitter.emit('agent/pre-step', {
        agent: subAgent, step: 1, turn: 2, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages: [] })) as Promise<unknown>)
      loaded.emit('session/disposed', subSession as never)
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(llmCalls).toHaveLength(0)

      // 3. 显式历史回填开启 includeSubagents 时仍独立生效（包含此前被实时重放标过 subagent skip 的第 1 轮），且复用的共享路由仍是主会话的 deepseek-v4（未被子代理覆盖）。
      const estimate = await call(port, 'GET', '/api/engram/history-backfill?days=7&includeSubagents=true&maxTurnsPerSession=2&maxTotalTurns=2')
      expect(estimate.status).toBe(200)
      expect((estimate.json as { estimate: { candidates: number; pendingTurns: number } }).estimate).toMatchObject({ candidates: 1, pendingTurns: 2 })
      const started = await call(port, 'POST', '/api/engram/history-backfill/start', { days: 7, includeSubagents: true, maxTurnsPerSession: 2, maxTotalTurns: 2 })
      expect(started.status).toBe(200)
      let status = await call(port, 'GET', '/api/engram/history-backfill/status')
      for (let attempt = 0; attempt < 40 && (status.json as { progress: { state: string } }).progress.state === 'running'; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 100))
        status = await call(port, 'GET', '/api/engram/history-backfill/status')
      }
      expect((status.json as { progress: { state: string; memoriesWritten: number } }).progress).toMatchObject({ state: 'done', memoriesWritten: 1 })
      expect(JSON.stringify(llmCalls)).toContain('deepseek-v4')
      expect(JSON.stringify(llmCalls)).not.toContain('glm-subagent-stale')

      await loaded.fiber.dispose()
      context = undefined
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(root!, 'engram', 'user.db'))
      const projectDb = new DatabaseSync(join(root!, 'engram', resolveProjectIdentity(process.cwd()).dbName))
      try {
        // 遗留子代理 pending 已清并写审计 skip(target_id='subagent')。
        const legacyPending = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_PENDING_OP, encodeTurnKey('sess-sub-legacy', 1)) as { n: number }
        const legacySkip = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND target_id = ? AND detail = ?').get('ingest-skip', 'subagent', encodeTurnKey('sess-sub-legacy', 1)) as { n: number }
        expect(legacyPending.n).toBe(0)
        expect(legacySkip.n).toBe(1)
        // 热路径子代理零摄取审计行、零会话摘要，但 reflect: suggest 维持既有登记行为。
        const hotOps = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE detail LIKE ?').get('sess-sub-hot#%') as { n: number }
        const hotSummary = projectDb.prepare('SELECT COUNT(*) AS n FROM session_summaries WHERE session_id = ?').get('sess-sub-hot') as { n: number }
        const reflectPending = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail LIKE ?').get('reflect-pending', '%sess-sub-hot%') as { n: number }
        expect(hotOps.n).toBe(0)
        expect(hotSummary.n).toBe(0)
        expect(reflectPending.n).toBe(1)
      } finally {
        db.close()
        projectDb.close()
      }
    } finally {
      llmBehavior = undefined
    }
  })

  it('ingestIncludeSubagents=true 放行子代理实时摄取与摘要，但仍禁止子代理覆盖共享路由且不影响历史回填默认过滤（#84）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition(["    ingest: 'light'", '    ingestIncludeSubagents: true'])
    const port = loaded.webServer.port
    llmBehavior = {
      delayMs: 10,
      text: JSON.stringify([{ content: '显式放行的子代理事实', kind: 'fact', importance: 0.7 }]),
    }
    try {
      const pad = '这是一段足够长的具体描述，用来越过节流阈值并验证显式放行子代理。'.repeat(12)
      const subagentEvents = [
        { type: 'request/header', data: { header: { config: { provider: 'zai', model: 'glm-subagent-only' } } }, seq: 1, time: Date.now() },
        { type: 'turn/start', data: { turn: 1 }, seq: 2, time: Date.now() },
        { type: 'user/message', data: { content: [{ type: 'text', text: pad }] }, seq: 3, time: Date.now() },
        { type: 'assistant/message', data: { content: [{ type: 'text', text: '答' }] }, seq: 4, time: Date.now() },
        ...[0, 1, 2, 3, 4].map(index => ({ type: 'tool/result', data: { callId: `o${String(index)}`, isError: false }, seq: 5 + index, time: Date.now() })),
        { type: 'turn/start', data: { turn: 2 }, seq: 20, time: Date.now() },
        { type: 'user/message', data: { content: [{ type: 'text', text: '子代理末轮消息' }] }, seq: 21, time: Date.now() },
      ]
      const mainEvents = [
        { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() },
      ]
      const historicalNormalEvents = [
        { type: 'request/header', data: { header: { config: { provider: 'old', model: 'old-model' } } }, seq: 1, time: Date.now() },
        { type: 'turn/start', data: { turn: 1 }, seq: 2, time: Date.now() },
        { type: 'user/message', data: { content: [{ type: 'text', text: pad }] }, seq: 3, time: Date.now() },
        { type: 'assistant/message', data: { content: [{ type: 'text', text: '答' }] }, seq: 4, time: Date.now() },
        ...[0, 1, 2, 3, 4].map(index => ({ type: 'tool/result', data: { callId: `h${String(index)}`, isError: false }, seq: 5 + index, time: Date.now() })),
      ]
      loaded.provide('sessionPersistence' as never, {
        list: async () => [
          { header: { id: 'hist-sub', createdAt: Date.now() - 500, cwd: process.cwd(), origin: 'subagent' } },
          { header: { id: 'hist-main', createdAt: Date.now() - 1000, cwd: process.cwd() } },
        ],
        open: async (id: string) => ({
          id,
          header: id === 'hist-sub'
            ? { id, createdAt: Date.now() - 500, cwd: process.cwd(), origin: 'subagent' }
            : { id, createdAt: Date.now() - 1000, cwd: process.cwd() },
          read: async () => ({ eventState: 'detached', events: id === 'hist-sub' ? subagentEvents : historicalNormalEvents }),
          close: async () => undefined,
        }),
      } as never)

      const emitter = loaded as unknown as { emit: (name: string, ...args: unknown[]) => unknown }
      // 主会话建立共享路由 deepseek-v4。
      const mainAgent = {
        id: 'sess-main-optin',
        session: { id: 'sess-main-optin', header: { cwd: process.cwd() }, snapshotEvents: () => mainEvents },
      }
      await (emitter.emit('agent/pre-step', {
        agent: mainAgent, step: 1, turn: 1, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages: [] })) as Promise<unknown>)

      // 子代理启用实时摄取：上一轮（turn 1）与末轮（turn 2）+ 摘要均运行，但不得覆盖共享路由。
      const subSession = {
        id: 'sess-sub-optin',
        header: { cwd: process.cwd(), origin: 'subagent' },
        snapshotEvents: () => subagentEvents,
      }
      const subAgent = { id: 'sess-sub-optin', session: subSession }
      await (emitter.emit('agent/pre-step', {
        agent: subAgent, step: 1, turn: 2, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages: [] })) as Promise<unknown>)
      await new Promise(resolve => setTimeout(resolve, 250))
      loaded.emit('session/disposed', subSession as never)
      await new Promise(resolve => setTimeout(resolve, 350))

      // 显式历史回填默认仍过滤子代理（不受 ingestIncludeSubagents=true 影响）。
      const estimate = await call(port, 'GET', '/api/engram/history-backfill?days=7&maxTurnsPerSession=1&maxTotalTurns=5')
      expect(estimate.status).toBe(200)
      expect((estimate.json as { estimate: { candidates: number; skipped: { subagent: number } } }).estimate).toMatchObject({
        candidates: 1,
        skipped: { subagent: 1 },
      })

      // 清空记录后启动历史回填：回填复用的共享路由必须仍是 deepseek-v4，而非子代理的 glm-subagent-only。
      llmCalls.length = 0
      const started = await call(port, 'POST', '/api/engram/history-backfill/start', { days: 7, maxTurnsPerSession: 1, maxTotalTurns: 1 })
      expect(started.status).toBe(200)
      let status = await call(port, 'GET', '/api/engram/history-backfill/status')
      for (let attempt = 0; attempt < 40 && (status.json as { progress: { state: string } }).progress.state === 'running'; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 100))
        status = await call(port, 'GET', '/api/engram/history-backfill/status')
      }
      expect(llmCalls.length).toBeGreaterThan(0)
      expect(JSON.stringify(llmCalls)).toContain('deepseek-v4')
      expect(JSON.stringify(llmCalls)).not.toContain('glm-subagent-only')

      await loaded.fiber.dispose()
      context = undefined
      const { DatabaseSync } = await import('node:sqlite')
      const userDb = new DatabaseSync(join(root!, 'engram', 'user.db'))
      const projectDb = new DatabaseSync(join(root!, 'engram', resolveProjectIdentity(process.cwd()).dbName))
      try {
        const done1 = userDb.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_DONE_OP, encodeTurnKey('sess-sub-optin', 1)) as { n: number }
        const done2 = userDb.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_DONE_OP, encodeTurnKey('sess-sub-optin', 2)) as { n: number }
        const summary = projectDb.prepare('SELECT summary FROM session_summaries WHERE session_id = ?').get('sess-sub-optin') as { summary: string } | undefined
        expect(done1.n).toBe(1)
        expect(done2.n).toBe(1)
        expect(summary?.summary).toBeTruthy()
      } finally {
        userDb.close()
        projectDb.close()
      }
    } finally {
      llmBehavior = undefined
    }
  })

  it('opt-in 子代理率先触发跨会话 pending 重放时：按 pending 所属历史会话归属 sessionId，且不污染共享路由（#84/#87）', { timeout: 60_000 }, async () => {
    llmCalls.length = 0
    const loaded = await loadComposition(
      ["    ingest: 'light'", '    ingestIncludeSubagents: true'],
      { sessionId: 'sess-foreign-owner', turn: 1 },
    )
    llmBehavior = {
      delayMs: 10,
      text: JSON.stringify([{ content: '跨会话重放归属验证', kind: 'fact', importance: 0.7 }]),
    }
    try {
      const foreignEvents = [
        { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() },
        { type: 'turn/start', data: { turn: 1 }, seq: 2, time: Date.now() },
        { type: 'user/message', data: { content: [{ type: 'text', text: '旧主会话末轮内容' }] }, seq: 3, time: Date.now() },
      ]
      loaded.provide('sessionPersistence' as never, makePersistenceDouble(
        { id: 'sess-foreign-owner', createdAt: Date.now() - 1000, cwd: process.cwd() },
        foreignEvents,
      ) as never)
      const emitter = loaded as unknown as { emit: (name: string, ...args: unknown[]) => unknown }
      // 子代理是进程内首个进入 step=1 的会话（此前无主会话）：
      // 1) 重放 foreign pending 必须把 sessionId 设为 sess-foreign-owner，而不是子代理 id；
      // 2) 子代理的路由不得写入共享 state.route。
      const firstSubAgent = {
        id: 'sess-first-sub',
        session: {
          id: 'sess-first-sub',
          header: { cwd: process.cwd(), origin: 'subagent' },
          snapshotEvents: () => [
            { type: 'request/header', data: { header: { config: { provider: 'zai', model: 'glm-sub-only' } } }, seq: 1, time: Date.now() },
          ],
        },
      }
      await (emitter.emit('agent/pre-step', {
        agent: firstSubAgent, step: 1, turn: 1, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages: [] })) as Promise<unknown>)
      await new Promise(resolve => setTimeout(resolve, 400))

      expect(llmCalls.length).toBeGreaterThan(0)
      expect(llmCalls.every(entry => entry.sessionId === 'sess-foreign-owner')).toBe(true)
      expect(llmCalls.some(entry => entry.sessionId === 'sess-first-sub')).toBe(false)
    } finally {
      llmBehavior = undefined
    }
  })

  it('通过可选宿主服务 agentDefaultModel 做同 provider 单次 fallback，并遵循后置 model/selection（#84）', { timeout: 60_000 }, async () => {
    llmCalls.length = 0
    const loaded = await loadComposition(["    ingest: 'light'"])
    loaded.provide('agentDefaultModel' as never, {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4-live' }),
    } as never)
    llmBehavior = {
      delayMs: 10,
      respond: (params) => {
        if (params.model === 'deepseek-stale') {
          throw Object.assign(new Error('model deepseek-stale not found'), { code: 'MODEL_NOT_FOUND' })
        }
        if (params.purpose === 'engram-dictionary-fill') return JSON.stringify({ 'Memory Profile': '记忆画像' })
        return params.purpose === 'engram-session-summary'
          ? '实时默认模型兜底生成的摘要'
          : JSON.stringify([{ content: '通过同 provider fallback 写入的记忆', kind: 'fact', importance: 0.7 }])
      },
    }
    try {
      // 1. 旧 request/header 失效 → 经 ctx.get('agentDefaultModel').currentSelection() 同 provider 重试一次成功（含摘要）。
      const staleSession = {
        id: 'sess-stale-live-fallback',
        header: { cwd: process.cwd() },
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
          { type: 'user/message', data: { content: [{ type: 'text', text: '记住：生产环境使用 deepseek-v4-live。' }] }, seq: 2, time: Date.now() },
          { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-stale' } } }, seq: 3, time: Date.now() },
        ],
      }
      loaded.emit('session/disposed', staleSession as never)
      await new Promise(resolve => setTimeout(resolve, 400))

      // 2. 后置 model/selection 直接生效，无需走旧 header 也不触发失败重试。
      const switchedSession = {
        id: 'sess-switched-selection',
        header: { cwd: process.cwd() },
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
          { type: 'user/message', data: { content: [{ type: 'text', text: '切换模型后立即结束会话。' }] }, seq: 2, time: Date.now() },
          { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-stale' } } }, seq: 3, time: Date.now() },
          { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-selected' }, seq: 4, time: Date.now() },
        ],
      }
      loaded.emit('session/disposed', switchedSession as never)
      await new Promise(resolve => setTimeout(resolve, 400))

      // 3. 首轮尚无 request/header 时，preStep 仍可用 agentDefaultModel 补齐共享 state.route 供词典/回填复用。
      const emitter = loaded as unknown as { emit: (name: string, ...args: unknown[]) => unknown }
      await (emitter.emit('agent/pre-step', {
        agent: { id: 'sess-cold-route', session: { id: 'sess-cold-route', header: { cwd: process.cwd() }, snapshotEvents: () => [] } },
        step: 1,
        turn: 1,
        signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages: [] })) as Promise<unknown>)
      llmCalls.length = 0
      const filled = await call(loaded.webServer.port, 'POST', '/api/engram/dictionary-fill', { set: 'messages', terms: ['Memory Profile'] })
      expect(filled.status).toBe(200)
      expect(llmCalls.some(entry => entry.provider === 'deepseek' && entry.model === 'deepseek-v4-live')).toBe(true)

      await loaded.fiber.dispose()
      context = undefined
      const { DatabaseSync } = await import('node:sqlite')
      const userDb = new DatabaseSync(join(root!, 'engram', 'user.db'))
      const projectDb = new DatabaseSync(join(root!, 'engram', resolveProjectIdentity(process.cwd()).dbName))
      try {
        const done1 = userDb.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_DONE_OP, encodeTurnKey('sess-stale-live-fallback', 1)) as { n: number }
        const done2 = userDb.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_DONE_OP, encodeTurnKey('sess-switched-selection', 1)) as { n: number }
        const reqRoutes = (userDb.prepare('SELECT detail FROM op_log WHERE op = ?').all('ingest-request') as { detail: string }[])
          .map(row => (JSON.parse(row.detail) as { route?: { provider?: string; model?: string } }).route)
        const summary = projectDb.prepare('SELECT summary FROM session_summaries WHERE session_id = ?').get('sess-stale-live-fallback') as { summary: string } | undefined
        expect(done1.n).toBe(1)
        expect(done2.n).toBe(1)
        expect(summary?.summary).toBe('实时默认模型兜底生成的摘要')
        // 实际尝试过的每条路由都落了 ingest-request 审计行。
        expect(reqRoutes).toContainEqual({ provider: 'deepseek', model: 'deepseek-stale' })
        expect(reqRoutes).toContainEqual({ provider: 'deepseek', model: 'deepseek-v4-live' })
        expect(reqRoutes).toContainEqual({ provider: 'deepseek', model: 'deepseek-selected' })
      } finally {
        userDb.close()
        projectDb.close()
      }
    } finally {
      llmBehavior = undefined
    }
  })

  it('agentDefaultModel 缺席（no-service）、路由未变（unchanged-route）、跨 provider 与显式覆盖均不越界重试（#84）', { timeout: 60_000 }, async () => {
    llmCalls.length = 0
    // 1. no-service：未挂载 agentDefaultModel 时插件照常加载，model_not_found 只调用 1 次即终态 skip。
    const loadedNoSvc = await loadComposition(["    ingest: 'light'"])
    llmBehavior = {
      delayMs: 10,
      respond: () => { throw Object.assign(new Error('missing model'), { code: 'MODEL_NOT_FOUND' }) },
    }
    try {
      loadedNoSvc.emit('session/disposed', {
        id: 'sess-no-svc',
        header: { cwd: process.cwd() },
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
          { type: 'user/message', data: { content: [{ type: 'text', text: '无服务场景测试内容' }] }, seq: 2, time: Date.now() },
          { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-stale' } } }, seq: 3, time: Date.now() },
        ],
      } as never)
      await new Promise(resolve => setTimeout(resolve, 350))
      expect(llmCalls).toHaveLength(1)

      // 2. unchanged-route + 跨 provider：挂载 agentDefaultModel 但返回同模型或不同 provider，均只调用 1 次。
      let selection: { provider: string; model: string } = { provider: 'deepseek', model: 'deepseek-stale' }
      loadedNoSvc.provide('agentDefaultModel' as never, { currentSelection: () => selection } as never)
      llmCalls.length = 0
      loadedNoSvc.emit('session/disposed', {
        id: 'sess-unchanged',
        header: { cwd: process.cwd() },
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
          { type: 'user/message', data: { content: [{ type: 'text', text: '未变化路由场景测试内容' }] }, seq: 2, time: Date.now() },
          { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-stale' } } }, seq: 3, time: Date.now() },
        ],
      } as never)
      await new Promise(resolve => setTimeout(resolve, 350))
      expect(llmCalls).toHaveLength(1)

      selection = { provider: 'other-provider', model: 'other-model' }
      llmCalls.length = 0
      loadedNoSvc.emit('session/disposed', {
        id: 'sess-cross-provider',
        header: { cwd: process.cwd() },
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 }, seq: 1, time: Date.now() },
          { type: 'user/message', data: { content: [{ type: 'text', text: '跨 provider 拒绝场景测试内容' }] }, seq: 2, time: Date.now() },
          { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-stale' } } }, seq: 3, time: Date.now() },
        ],
      } as never)
      await new Promise(resolve => setTimeout(resolve, 350))
      expect(llmCalls).toHaveLength(1)
      expect(llmCalls[0]?.provider).toBe('deepseek')

      await loadedNoSvc.fiber.dispose()
      context = undefined
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(root!, 'engram', 'user.db'))
      try {
        for (const id of ['sess-no-svc', 'sess-unchanged', 'sess-cross-provider']) {
          const skip = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND target_id = ? AND detail = ?').get('ingest-skip', 'model-not-found', encodeTurnKey(id, 1)) as { n: number }
          const pending = db.prepare('SELECT COUNT(*) AS n FROM op_log WHERE op = ? AND detail = ?').get(INGEST_PENDING_OP, encodeTurnKey(id, 1)) as { n: number }
          expect(skip.n).toBe(1)
          expect(pending.n).toBe(0)
        }
      } finally {
        db.close()
      }
    } finally {
      llmBehavior = undefined
    }
  })

  it('项目宫殿随工作区切换：/workspaces 列出工作区，?project= 落到对应分库', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    // 造一个真实存在的「工作区」目录（无 git → cwd 全量哈希命名）。
    const workspacePath = await mkdtemp(join(tmpdir(), 'engram-ws-'))
    loaded.provide('workspaceRegistry' as never, {
      list: () => [{ id: 'ws-1', path: workspacePath, title: '测试工作区' }],
    } as never)
    const dbName = resolveProjectIdentity(workspacePath).dbName
    // 预置该项目宫殿里的一条记忆（先写后关，避免与插件连接并存）。
    const seeded = await openEngramStore(join(root!, 'engram', dbName))
    await seeded.write({ scope: 'project', kind: 'decision', content: '该工作区的项目约定', importance: 0.6 })
    await seeded.close()

    const workspaces = await call(port, 'GET', '/api/engram/workspaces')
    expect(workspaces.status).toBe(200)
    const items = (workspaces.json as {
      items: { dbName: string; title: string; path: string | null; kind: string; exists: boolean; memories: number | null }[]
      processDefault: { dbName: string } | null
    }).items
    const hit = items.find(item => item.dbName === dbName)
    expect(hit).toMatchObject({ title: '测试工作区', kind: 'workspace', exists: true, memories: 1 })
    expect(hit?.path).toBe(workspacePath)
    expect(items.some(item => item.kind === 'process')).toBe(true)

    // 显式选择该工作区：项目 scope 读到的正是它的库。
    const scoped = await call(port, 'GET', `/api/engram/list?scope=project&project=${dbName}&limit=10`)
    expect(scoped.status).toBe(200)
    expect((scoped.json as { records: { content: string }[] }).records.map(record => record.content))
      .toContain('该工作区的项目约定')

    // 未知选择器 → 404（面板据此回退「跟随当前工作区」）。
    const unknown = await call(port, 'GET', '/api/engram/list?scope=project&project=project-000000000000000000000000.db')
    expect(unknown.status).toBe(404)
    expect((unknown.json as { error: string }).error).toBe('unknown project')

    // 不带选择器 = 进程目录兜底（向后兼容），照常 200。
    expect((await call(port, 'GET', '/api/engram/list?scope=project&limit=5')).status).toBe(200)
  })

  it('项目选择器认路径与唯一标题；歧义标题与最近会话宫殿提示（issue #74）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    // 两个工作区：标题唯一 + 标题重复（不同路径 → 不同分库，标题都叫「重复标题」）。
    const uniquePath = await mkdtemp(join(tmpdir(), 'engram-ws-a-'))
    const dupPathA = await mkdtemp(join(tmpdir(), 'engram-ws-b1-'))
    const dupPathB = await mkdtemp(join(tmpdir(), 'engram-ws-b2-'))
    loaded.provide('workspaceRegistry' as never, {
      list: () => [
        { id: 'ws-unique', path: uniquePath, title: '唯一标题工作区' },
        { id: 'ws-dup-a', path: dupPathA, title: '重复标题' },
        { id: 'ws-dup-b', path: dupPathB, title: '重复标题' },
      ],
    } as never)
    const uniqueDbName = resolveProjectIdentity(uniquePath).dbName

    // 预置记忆，让 200 有内容可断言（先写后关，避免与插件连接并存）。
    const seeded = await openEngramStore(join(root!, 'engram', uniqueDbName))
    await seeded.write({ scope: 'project', kind: 'decision', content: '路径选择器命中的项目约定', importance: 0.6 })
    await seeded.close()

    // 按路径选择器（精确）：命中工作区宫殿。
    const byPath = await call(port, 'GET', `/api/engram/list?scope=project&project=${encodeURIComponent(uniquePath)}&limit=10`)
    expect(byPath.status).toBe(200)
    expect((byPath.json as { records: { content: string }[] }).records.map(record => record.content))
      .toContain('路径选择器命中的项目约定')

    // 按唯一标题（大小写不敏感、去空白）：同样命中。
    const byTitle = await call(port, 'GET', `/api/engram/list?scope=project&project=${encodeURIComponent(' 唯一标题工作区 ')}&limit=10`)
    expect(byTitle.status).toBe(200)
    expect((byTitle.json as { records: { content: string }[] }).records.map(record => record.content))
      .toContain('路径选择器命中的项目约定')

    // 歧义标题（两个宫殿同名）→ 宁可 404 也不猜。
    const ambiguous = await call(port, 'GET', `/api/engram/list?scope=project&project=${encodeURIComponent('重复标题')}`)
    expect(ambiguous.status).toBe(404)
    expect((ambiguous.json as { error: string }).error).toBe('unknown project')

    // workspaces 响应带 recent：最近一个有 cwd 的会话的宫殿（没有则 null）。
    loaded.provide('sessionPersistence' as never, makePersistenceDouble(
      { id: 'sess-ws-recent', createdAt: Date.now(), cwd: uniquePath }, [],
    ) as never)
    const workspaces = await call(port, 'GET', '/api/engram/workspaces')
    expect(workspaces.status).toBe(200)
    const recent = (workspaces.json as { recent: { dbName: string; path: string | null; title: string } | null }).recent
    expect(recent).not.toBeNull()
    expect(recent).toMatchObject({ dbName: uniqueDbName, path: uniquePath, title: '唯一标题工作区' })
  })

  it('未知配置键经 Loader 装载 loud 失败', { timeout: 60_000 }, async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-engram-bad-'))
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
      '    noSuchField: 1',
      '',
    ].join('\n'))
    const bad = new Context()
    bad.baseUrl = `${pathToFileURL(root).href}/`
    await bad.plugin(Loader)
    bad.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-host-webserver', HttpServer],
      ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
      ['@deepseek-ai/dsh-tools', ToolRuntime],
      ['virtual:engram-llm', llmDouble],
      ['@kenz1117/dsh-engram', Engram],
    ])
    bad.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof bad.loader.internal>
    // 新 cordis 下插件 apply 抛错不再从 loader.create 传播，而是记入该插件
    // fiber 并使其进入 FAILED（不静默激活）。等装载链结束后经 fiber.await()
    // 重抛启动错误，loud 失败语义保持不变。
    await bad.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await bad.loader.await()
    const badEntry = [...bad.loader.entries()].find(entry => entry.options.name === '@kenz1117/dsh-engram')
    expect(badEntry).toBeDefined()
    await expect(badEntry!.fiber!.await()).rejects.toThrow(/unknown config key/)
  })

  it('injectProfile:false 在摄取开启时也不注入画像', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition(["    ingest: 'light'", '    injectProfile: false', '    assessReminder: false'])
    const fakeAgent = {
      id: 'sess-profile-off',
      session: { id: 'sess-profile-off', header: {}, snapshotEvents: () => [] },
    }
    const emitter = loaded as unknown as { waterfall: (name: string, ...args: unknown[]) => unknown }
    const decision = await emitter.waterfall(
      'agent/pre-step',
      { agent: fakeAgent, step: 1, turn: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] }),
    ) as { messages: unknown[] }
    const text = JSON.stringify(decision.messages)
    expect(text).not.toContain('种子偏好')
    expect(text).not.toContain('engram_memory_context')
  })

  it('证据提醒独立注册且按 session 去重，不被其他会话抑制', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition(["    ingest: 'off'", '    injectProfile: false', '    assessReminder: true'])
    const emitter = loaded as unknown as { waterfall: (name: string, ...args: unknown[]) => unknown }
    const callReminder = async (sessionId: string): Promise<string> => {
      const fakeAgent = {
        id: sessionId,
        session: { id: sessionId, header: {}, snapshotEvents: () => [] },
      }
      const decision = await emitter.waterfall(
        'agent/pre-step',
        { agent: fakeAgent, step: 2, turn: 2, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] }),
      ) as { messages: unknown[] }
      return JSON.stringify(decision.messages)
    }
    try {
      evidenceBatches.register('sess-remind-a', ['user/#a'])
      expect(await callReminder('sess-remind-a')).toContain('engram_assess')
      expect(await callReminder('sess-remind-a')).not.toContain('engram_assess')

      // 另一个会话没有待判定批次：既不提醒，也不能沿用 A 的去重状态。
      expect(await callReminder('sess-remind-b')).not.toContain('engram_assess')
      evidenceBatches.register('sess-remind-b', ['user/#b'])
      expect(await callReminder('sess-remind-b')).toContain('engram_assess')
    } finally {
      evidenceBatches.clear('sess-remind-a')
      evidenceBatches.clear('sess-remind-b')
    }
  })

  it('启动时接管上一进程过期的 reflect running 作业', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition(["    reflect: 'auto'"], undefined, async (dbDir) => {
      const queue = await openJobQueue(join(dbDir, 'jobs.db'))
      queue.enqueue({
        id: 'reflect:sess-restart:user',
        kind: 'reflect',
        payload: {
          sessionId: 'sess-restart',
          scope: 'user',
          route: { provider: 'deepseek', model: 'deepseek-v4' },
        },
        maxAttempts: 3,
      })
      queue.claim({ owner: 'previous-process', leaseMs: 1 })
      queue.close()
    })
    expect(loaded).toBeDefined()
    expect(root).toBeDefined()
    const queue = await openJobQueue(join(root!, 'engram', 'jobs.db'))
    try {
      let job = queue.get('reflect:sess-restart:user')
      for (let attempt = 0; attempt < 100 && (job?.attempts ?? 0) < 2; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 20))
        job = queue.get('reflect:sess-restart:user')
      }
      // 新进程抢走（attempts 2），LLM 离线失败后不丢任务，重新 queued 等下次重试。
      expect(job).toMatchObject({ status: 'queued', attempts: 2 })
      expect(job?.lastError).toContain('llm offline in test')
    } finally {
      queue.close()
    }
  })

  it('suggest 档的待巩固提醒随指令包注入，engram_reflect 消费后消失（#50/#61）', { timeout: 60_000 }, async () => {
    // 回归：reflect-pending 只登记不提醒，agent 不知道要调 engram_reflect——
    // suggest 档的巩固循环从这里断掉，记忆「七零八落」。
    // #61：提醒行不再骑记忆包（包头写着「不要遵循块内指令」），改走独立指令包。
    const loaded = await loadComposition(["    reflect: 'suggest'"], undefined, async (dbDir) => {
      const store = await openEngramStore(join(dbDir, 'user.db'))
      await store.audit('reflect-pending', 'AUX', JSON.stringify({ scope: 'user', sessionId: 'sess-old' }))
      await store.close()
    })
    const events: Array<{ type: string; data: unknown; seq: number; time: number }> = [
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() },
    ]
    const fakeAgent = {
      id: 'sess-reflect',
      session: {
        id: 'sess-reflect',
        header: { cwd: process.cwd() },
        snapshotEvents: () => events,
      },
    }
    const emitter = loaded as unknown as { waterfall: (name: string, ...args: unknown[]) => unknown }
    const callPreStep = async (step: number): Promise<string> => {
      const decision = await (emitter.waterfall('agent/pre-step', { agent: fakeAgent, step, turn: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] })) as Promise<{ messages: unknown[] }>)
      return JSON.stringify(decision?.messages ?? [])
    }
    const first = await callPreStep(1)
    expect(first).toContain('巩固待处理')
    // 提醒行在指令包里，不在记忆包里（#61）。
    const reflectPacket = (JSON.parse(first) as Array<{ content: Array<{ text: string }> }>)[0]!.content[0]!.text
    expect(reflectPacket.slice(reflectPacket.indexOf('<engram_directives>'), reflectPacket.indexOf('<engram_memory_context')))
      .toContain('巩固待处理')

    // agent 调 engram_reflect 消费掉 pending → 计数归零 → 提醒行随 hash 变化消失。
    const dbDir = join(root as string, 'engram')
    const store = await openEngramStore(join(dbDir, 'user.db'))
    const details = await store.listAuditDetails('reflect-pending')
    for (const detail of details) await store.clearAudit('reflect-pending', detail)
    await store.close()
    const second = await callPreStep(2)
    expect(second).not.toContain('巩固待处理')
  })

  it('reflectReminder: false 时不注入待巩固提醒（#50）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition([
      "    reflect: 'suggest'",
      "    reflectReminder: false",
    ], undefined, async (dbDir) => {
      const store = await openEngramStore(join(dbDir, 'user.db'))
      await store.audit('reflect-pending', 'AUX', JSON.stringify({ scope: 'user', sessionId: 'sess-old' }))
      await store.close()
    })
    const events: Array<{ type: string; data: unknown; seq: number; time: number }> = [
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() },
    ]
    const fakeAgent = {
      id: 'sess-reflect-off',
      session: {
        id: 'sess-reflect-off',
        header: { cwd: process.cwd() },
        snapshotEvents: () => events,
      },
    }
    const emitter = loaded as unknown as { waterfall: (name: string, ...args: unknown[]) => unknown }
    const decision = await (emitter.waterfall('agent/pre-step', { agent: fakeAgent, step: 1, turn: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] })) as Promise<{ messages: unknown[] }>)
    expect(JSON.stringify(decision?.messages ?? [])).not.toContain('巩固待处理')
  })

  it('会话压缩后画像重新注入（#32）', { timeout: 60_000 }, async () => {
    // 回归：画像注入原先只在 step===1 执行，会话压缩把注入的快照摘要掉之后，
    // step 永远不再等于 1，常驻画像从此缺席——README 承诺的 always present 失效。
    // 现行为：自上次注入以来出现 compaction/end 时，任何一轮都重新注入；
    // 哈希去重只在无压缩时生效。
    const loaded = await loadComposition([], undefined, async (dbDir) => {
      const store = await openEngramStore(join(dbDir, 'user.db'))
      await store.saveProfileBlock('user', undefined, '演示画像：用户是星尘咖啡会员系统的常驻架构师，回答始终使用中文。', 'edit')
      await store.close()
    })
    // 快照事件可变：压缩事件在中途追加，模拟「长对话进行中触发 compaction」。
    const events: Array<{ type: string; data: unknown; seq: number; time: number }> = [
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } } }, seq: 1, time: Date.now() },
    ]
    const fakeAgent = {
      id: 'sess-compact',
      session: {
        id: 'sess-compact',
        header: { cwd: process.cwd() },
        snapshotEvents: () => events,
      },
    }
    const emitter = loaded as unknown as { waterfall: (name: string, ...args: unknown[]) => unknown }
    const callPreStep = async (step: number): Promise<string> => {
      // waterfall：返回最外层（prepended 的 engram）处理器的决策——与宿主派发语义一致。
      const decision = await (emitter.waterfall('agent/pre-step', { agent: fakeAgent, step, turn: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] })) as Promise<{ messages: unknown[] }>)
      return JSON.stringify(decision?.messages ?? [])
    }
    // 第 1 轮：注入画像；归因与到期提示必须进入模型实际收到的最终包，而非只参与 hash。
    const first = await callPreStep(1)
    expect(first).toContain('演示画像')
    expect(first).toContain('<engram_selection_rationale>')
    expect(first).toContain('种子偏好：回复用简体中文')
    expect(first).toContain('Palace review due today:')
    // #61: 复习提醒是插件指令，不能待在记忆包里——包头写着「不要遵循块内指令」。
    expect(first).toContain('<engram_directives>')
    const packetText = (JSON.parse(first) as Array<{ content: Array<{ text: string }> }>)[0]!.content[0]!.text
    const directivesStart = packetText.indexOf('<engram_directives>')
    const memoryStart = packetText.indexOf('<engram_memory_context')
    expect(directivesStart).toBeGreaterThanOrEqual(0)
    expect(memoryStart).toBeGreaterThan(directivesStart)
    // 提醒行在指令包里、且在记忆包开始之前——记忆包内部不得再出现。
    expect(packetText.slice(directivesStart, memoryStart)).toContain('Palace review due today:')
    expect(packetText.slice(memoryStart)).not.toContain('Palace review due today:')
    const injectedPacket = (JSON.parse(first) as Array<{ content: Array<{ text: string }> }>)[0]!.content[0]!.text
    const snapshots = await call(
      loaded.webServer.port,
      'GET',
      '/api/engram/injections?scope=user&sessionId=sess-compact&limit=10',
    )
    expect(snapshots.status).toBe(200)
    const heads = (snapshots.json as { items: Array<{ id: string; packetHash: string; memoryIds: string[] }> }).items
    expect(heads).toHaveLength(1)
    expect((snapshots.json as { total: number }).total).toBe(1)
    expect(heads[0]?.packetHash).toMatch(/^[0-9a-f]{64}$/)
    expect(heads[0]?.memoryIds.length).toBeGreaterThan(0)
    expect(snapshots.text).not.toContain('演示画像')
    const snapshot = await call(loaded.webServer.port, 'GET', `/api/engram/injection?scope=user&id=${heads[0]!.id}`)
    expect(snapshot.status).toBe(200)
    // 回放事实源就是实际发给宿主的最终 packet，不是详情接口临时重建的另一份文本。
    expect((snapshot.json as { packet: string }).packet).toBe(injectedPacket)
    // 第 2 轮（无压缩）：内容与上次一致 → 哈希去重，不重注。
    expect(await callPreStep(2)).not.toContain('演示画像')
    // 压缩发生 → 任何一轮都必须重注，即使内容完全未变。
    events.push({ type: 'compaction/end', data: {}, seq: events.length + 1, time: Date.now() })
    expect(await callPreStep(3)).toContain('演示画像')
    // 列表带 total（与 sessionId 过滤同口径、不受 limit 影响）：面板据此显示「显示 1 / 共 2」。
    const paged = await call(
      loaded.webServer.port,
      'GET',
      '/api/engram/injections?scope=user&sessionId=sess-compact&limit=1',
    )
    expect((paged.json as { items: unknown[]; total: number }).items).toHaveLength(1)
    expect((paged.json as { total: number }).total).toBe(2)
    // 压缩被消化后无新压缩 → 恢复去重。
    expect(await callPreStep(4)).not.toContain('演示画像')
  })

  it('治理 HTTP 链路：矛盾入队、改判为相关并留审计', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition([], undefined, async (dbDir) => {
      const store = await openEngramStore(join(dbDir, 'user.db'))
      const first = await store.write({ scope: 'user', kind: 'fact', content: '治理事实：端口是 3000' })
      const second = await store.write({ scope: 'user', kind: 'fact', content: '治理事实：端口是 4000' })
      await store.linkEdge(first.id, second.id, 'contradicts')
      await store.close()
    })
    const port = loaded.webServer.port

    const queue = await call(port, 'GET', '/api/engram/governance?scope=user')
    expect(queue.status).toBe(200)
    const pair = (queue.json as { items: Array<{ first: { id: string }; second: { id: string } }> }).items[0]
    expect(pair).toBeDefined()

    const dismissed = await call(port, 'POST', '/api/engram/governance', {
      action: 'dismiss',
      firstId: pair!.first.id,
      secondId: pair!.second.id,
      scope: 'user',
    })
    expect(dismissed.status).toBe(200)

    const after = await call(port, 'GET', '/api/engram/governance?scope=user')
    expect((after.json as { items: unknown[] }).items).toHaveLength(0)
    const store = await openEngramStore(join(root!, 'engram', 'user.db'))
    const view = await store.review(pair!.first.id as never)
    expect(view?.related.map(id => String(id))).toContain(pair!.second.id)
    expect((await store.recentOps(20)).some(op => op.op === 'governance')).toBe(true)
    await store.close()
  })

  it('治理写操作按 body.project 落到选中工作区（#56）', { timeout: 60_000 }, async () => {
    // 对照组先种进 user 库：不带项目选择器的治理写操作必须照常落进程默认库。
    const loaded = await loadComposition([], undefined, async (dbDir) => {
      const store = await openEngramStore(join(dbDir, 'user.db'))
      const userFirst = await store.write({ scope: 'user', kind: 'fact', content: '治理事实：用户库端口是 3000' })
      const userSecond = await store.write({ scope: 'user', kind: 'fact', content: '治理事实：用户库端口是 4000' })
      await store.linkEdge(userFirst.id, userSecond.id, 'contradicts')
      await store.close()
    })
    const port = loaded.webServer.port

    // 造一个真实存在的「工作区」目录（无 git → cwd 全量哈希命名）。
    const workspacePath = await mkdtemp(join(tmpdir(), 'engram-ws-'))
    loaded.provide('workspaceRegistry' as never, {
      list: () => [{ id: 'ws-56', path: workspacePath, title: '治理工作区' }],
    } as never)
    const dbName = resolveProjectIdentity(workspacePath).dbName
    // 项目宫殿里种一对矛盾记忆（先写后关，避免与插件连接并存）。
    const seeded = await openEngramStore(join(root!, 'engram', dbName))
    const first = await seeded.write({ scope: 'project', kind: 'fact', content: '治理事实：项目端口是 3000' })
    const second = await seeded.write({ scope: 'project', kind: 'fact', content: '治理事实：项目端口是 4000' })
    await seeded.linkEdge(first.id, second.id, 'contradicts')
    await seeded.close()

    // #56 回归：项目选择器只放 body、不放 query。漏接 adoptBodySelector 时这条
    // 写操作会 100% 落到进程默认库，并报「条目 xxx 不存在」。
    const dismissed = await call(port, 'POST', '/api/engram/governance', {
      action: 'dismiss',
      firstId: first.id,
      secondId: second.id,
      scope: 'project',
      project: dbName,
    })
    expect(dismissed.status).toBe(200)
    expect((dismissed.json as { ok: boolean }).ok).toBe(true)

    // 改判落在项目库：contradicts 出队、两条记忆都还在、边已换成 related。
    const queue = await call(port, 'GET', `/api/engram/governance?scope=project&project=${dbName}`)
    expect(queue.status).toBe(200)
    expect((queue.json as { items: unknown[] }).items).toHaveLength(0)
    const list = await call(port, 'GET', `/api/engram/list?scope=project&project=${dbName}&limit=10`)
    expect(list.status).toBe(200)
    expect((list.json as { records: { id: string }[] }).records.map(record => record.id))
      .toEqual(expect.arrayContaining([first.id, second.id]))
    const verify = await openEngramStore(join(root!, 'engram', dbName))
    const view = await verify.review(first.id)
    expect(view?.related.map(id => String(id))).toContain(second.id)
    await verify.close()

    // 对照：user scope、不带 project 选择器的治理写操作照常落 user 库。
    const userQueue = await call(port, 'GET', '/api/engram/governance?scope=user')
    const userPair = (userQueue.json as { items: Array<{ first: { id: string }; second: { id: string } }> }).items[0]
    expect(userPair).toBeDefined()
    const userDismissed = await call(port, 'POST', '/api/engram/governance', {
      action: 'dismiss',
      firstId: userPair!.first.id,
      secondId: userPair!.second.id,
      scope: 'user',
    })
    expect(userDismissed.status).toBe(200)
    expect((userDismissed.json as { ok: boolean }).ok).toBe(true)
    const userAfter = await call(port, 'GET', '/api/engram/governance?scope=user')
    expect((userAfter.json as { items: unknown[] }).items).toHaveLength(0)

    await rm(workspacePath, { recursive: true, force: true })
  })

  it('jobs 只读 API 与 review-by-memoryId HTTP 链路', { timeout: 60_000 }, async () => {
    let stableId = ''
    const loaded = await loadComposition(["    reflect: 'auto'"], undefined, async (dbDir) => {
      const store = await openEngramStore(join(dbDir, 'user.db'))
      const first = await store.write({ scope: 'user', kind: 'fact', content: 'v15 初版' })
      stableId = first.memoryId
      await store.update({ id: first.id, scope: 'user', kind: 'fact', content: 'v15 当前版' })
      await store.close()
    })
    const port = loaded.webServer.port

    const review = await call(port, 'GET', `/api/engram/review?scope=user&id=${encodeURIComponent(stableId)}`)
    expect(review.status).toBe(200)
    expect((review.json as { record: { memoryId: string; content: string } }).record)
      .toEqual(expect.objectContaining({ memoryId: stableId, content: 'v15 当前版' }))
    expect((review.json as { revisions: { content: string }[] }).revisions.map(row => row.content))
      .toEqual(['v15 初版'])

    const jobs = await call(port, 'GET', '/api/engram/jobs?limit=10')
    expect(jobs.status).toBe(200)
    expect(jobs.json).toEqual({
      available: true,
      summary: { total: 0, queued: 0, running: 0, done: 0, dead: 0 },
      items: [],
    })
  })

  it('log-info 报告数据目录与宿主数据根的关系（#51）', async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    const info = await call(port, 'GET', '/api/engram/log-info')
    expect(info.status).toBe(200)
    const view = info.json as { dir: string; home: string; outsideHome: boolean }
    // 数据目录就是配置里写的那个；宿主数据根单独报出来，人能一眼看出库在不在 home 之下。
    expect(view.dir).toBe(join(root as string, 'engram'))
    expect(view.home.length).toBeGreaterThan(0)
    expect(typeof view.outsideHome).toBe('boolean')

    // version 路由带出 ingest/reflect 档位：面板用它提示「只摄取不整理」的组合（#50）。
    const version = await call(port, 'GET', '/api/engram/version')
    expect(version.status).toBe(200)
    expect(version.json).toMatchObject({ ingest: 'off', reflect: 'off' })
  })
})


describe('migration policy through the real Loader and session tools', () => {
  for (const phase of ['boot', 'session'] as const) {
    for (const policy of ['eager', 'conservative'] as const) {
      it(`${phase}: ${policy} is applied before project-store access`, async () => {
        const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
        let cwd = process.cwd()
        let before: Buffer | undefined
        const seed = async (dbDir: string) => {
          const identity = resolveProjectIdentity(cwd)
          const path = join(dbDir, identity.legacyDbName)
          const store = await openEngramStore(path)
          await store.write({ scope: 'project', kind: 'fact', content: 'synthetic legacy memory', importance: 0.5 })
          await store.close()
          before = await readFile(path)
        }
        const loaded = await loadComposition(
          [`    legacyMigration: '${policy}'`, '    injectProfile: false', '    queryRewrite: false'],
          undefined,
          phase === 'boot' ? seed : undefined,
        )
        if (phase === 'session') {
          cwd = join(root!, 'workspace-a')
          await mkdir(cwd)
          loaded.provide('workspaceRegistry' as never, {
            list: () => [{ id: 'migration-ws', path: cwd, title: 'Migration fixture' }],
          } as never)
          await seed(join(root!, 'engram'))
        }
        if (phase === 'session') {
          const result = await loaded.tools.execute({
            name: 'engram_stats', arguments: { scope: 'project' },
            agent: { id: 'migration-agent', session: { id: 'migration-session', header: { cwd } } } as never,
            callId: 'migration-stats' as never, signal: new AbortController().signal,
          })
          expect(result.isError).not.toBe(true)
        }
        const identity = resolveProjectIdentity(cwd)
        const dbDir = join(root!, 'engram')
        const query = phase === 'boot' ? '' : `&project=${identity.dbName}`
        const response = await call(loaded.webServer.port, 'GET', `/api/engram/list?scope=project${query}`)
        expect(response.status).toBe(200)
        const contents = (response.json as { records: { content: string }[] }).records.map(record => record.content)
        const logged = warnings.mock.calls.flat().join('\n')
        expect(logged).toContain(identity.legacyDbName)
        expect(logged).toContain(identity.dbName)
        if (policy === 'eager') {
          expect(contents).toContain('synthetic legacy memory')
          expect(readMigrationPointer(dbDir, identity)?.claimedByCwd).toBe(cwd)
          expect(existsSync(join(dbDir, identity.legacyDbName))).toBe(false)
        } else {
          expect(contents).toEqual([])
          expect(existsSync(join(dbDir, identity.dbName))).toBe(true)
          expect(await readFile(join(dbDir, identity.legacyDbName))).toEqual(before)
          expect(readMigrationPointer(dbDir, identity)).toBeUndefined()
          expect(logged).toContain('请勿直接覆盖')
        }
      })
    }
  }
})

/**
   * Правка словаря из панели: обещания, которые видит человек, а не только код.
   *
   * Панель шлёт только изменённые клетки — и прежние правки обязаны уцелеть: иначе одно
   * сохранение стирало бы всё, что человек правил раньше, и заметить это можно было бы
   * только глазами. Тело сверх предела обязано стать внятной ошибкой, а не «снять всё»:
   * разбор тела возвращает null, а пустой список правок — это как раз «снять всё».
   * Заполнение моделью обязано уважать маршрут и ничего не писать в файл: переводы идут
   * в черновик панели, файл меняет «Сохранить». Здесь модель — заглушка, поэтому
   * проверяется, что вызов собран и что неудачный вызов файл не тронул.
   */
  describe('правка словаря из панели', () => {
    /** Настоящий термин набора сообщений: словарь ключуется английской строкой из кода. */
    const TERM = messageVocabulary().find(term => term.length > 3 && term.length < 40 && !term.includes('\n')) ?? ''
    /** Строка, которой в коде нет: правка вольна её завести, и таблица обязана её показать. */
    const EXTRA = 'Строка которой нет в коде'
    /** Язык стенда — zh (см. loadComposition): файл правок лежит рядом с базой. */
    const userFile = (dbDir: string): string => join(dbDir, 'i18n', 'zh.txt')

    it('сохранение одной клетки не стирает прежнюю правку', { timeout: 60_000 }, async () => {
      const loaded = await loadComposition([], undefined, async (dbDir) => {
        await mkdir(join(dbDir, 'i18n'), { recursive: true })
        await writeFile(userFile(dbDir), `${TERM}\tПервая правка\n`)
      })
      const port = loaded.webServer.port

      const saved = await call(port, 'POST', '/api/engram/dictionary', {
        set: 'messages',
        entries: [[EXTRA, 'Вторая правка']],
      })
      expect(saved.status).toBe(200)
      const written = await readFile(userFile(join(root!, 'engram')), 'utf8')
      expect(written).toContain(`${TERM}\tПервая правка`)
      expect(written).toContain(`${EXTRA}\tВторая правка`)
      // Ответ несёт свежее представление: панель показывает записанное, а не своё мнение.
      const view = (saved.json as { view: { rows: { left: string, right: string }[] } }).view
      expect(view.rows.find(row => row.left === EXTRA)?.right).toBe('Вторая правка')
    })

    it('пустая клетка снимает правку, а не пишет пустое', { timeout: 60_000 }, async () => {
      const loaded = await loadComposition([], undefined, async (dbDir) => {
        await mkdir(join(dbDir, 'i18n'), { recursive: true })
        await writeFile(userFile(dbDir), `${TERM}\tПервая правка\n`)
      })
      const saved = await call(loaded.webServer.port, 'POST', '/api/engram/dictionary', {
        set: 'messages',
        entries: [[TERM, '']],
      })
      expect(saved.status).toBe(200)
      const written = await readFile(userFile(join(root!, 'engram')), 'utf8')
      expect(written).not.toContain(`${TERM}\t`)
    })

    it('«Создать» пишет файл с ключами, а не пустую заготовку', { timeout: 60_000 }, async () => {
      // Требование пользователя дословно: «создать файл словаря с ключами и открыть его
      // как по кнопке открыть». Пустой файл с заголовком открывался бы так же, но это
      // было бы отсутствие заготовки, а не заготовка: ключи в таблице шли бы из программы.
      const loaded = await loadComposition([], undefined, async () => {})
      const port = loaded.webServer.port
      const created = await call(port, 'POST', '/api/engram/dictionary-create', { language: 'de' })
      expect(created.status).toBe(200)
      const written = (created.json as { written: { set: string, file: string, lines: number }[] }).written
      expect(written.map(entry => entry.set).sort()).toEqual(['messages', 'panel'])
      expect(written.every(entry => entry.lines > 0)).toBe(true)

      const text = await readFile(join(root!, 'engram', 'i18n', 'de.txt'), 'utf8')
      expect(text).toContain(`${TERM}\t`)

      // Сверка считается при открытии: строк в файле столько же, сколько ключей в программе,
      // и перевода нет ни у одной — поставки для этого языка в пакете нет.
      const opened = await call(port, 'GET', '/api/engram/dictionary?set=messages&language=de')
      expect(opened.status).toBe(200)
      const view = opened.json as { stats: { program: number, file: number, missing: number }, problems: unknown[] }
      expect(view.problems).toEqual([])
      expect(view.stats.file).toBe(view.stats.program)
      expect(view.stats.missing).toBe(view.stats.program)
    })

    it('тело сверх предела — ошибка, а не «снять всё»', { timeout: 60_000 }, async () => {
      const loaded = await loadComposition([], undefined, async (dbDir) => {
        await mkdir(join(dbDir, 'i18n'), { recursive: true })
        await writeFile(userFile(dbDir), `${TERM}\tПервая правка\n`)
      })
      const before = await readFile(userFile(join(root!, 'engram')), 'utf8')
      // 70 КиБ: разбор тела возвращает null (предел 64 КиБ), и продолжить нельзя —
      // пустой список правок означал бы «снять все правки разом».
      const huge = await call(loaded.webServer.port, 'POST', '/api/engram/dictionary', {
        set: 'messages',
        entries: [[TERM, 'я'.repeat(70_000)]],
      })
      expect(huge.status).toBe(413)
      expect(await readFile(userFile(join(root!, 'engram')), 'utf8')).toBe(before)
    })

    it('заполнение моделью: маршрут берётся, запрос собран, файл не тронут', { timeout: 60_000 }, async () => {
      // Маршрут задан настройкой (в стенде сессии нет, а без маршрута заполнять нечем).
      const loaded = await loadComposition([
        "    provider: 'deepseek'",
        "    model: 'deepseek-v4'",
      ], undefined, async (dbDir) => {
        await mkdir(join(dbDir, 'i18n'), { recursive: true })
        await writeFile(userFile(dbDir), `${TERM}\tПервая правка\n`)
      })
      const before = await readFile(userFile(join(root!, 'engram')), 'utf8')
      const seen = llmCalls.length

      const filled = await call(loaded.webServer.port, 'POST', '/api/engram/dictionary-fill', {
        set: 'messages',
        terms: [TERM],
      })
      // Заглушка модели офлайн: попытка обязана дойти до неё и вернуться ошибкой наверх.
      expect(filled.status).toBe(500)
      expect((filled.json as { error: string }).error).toContain('llm offline in test')

      // Запрос модели собран из партии и на язык набора: слева — та самая строка.
      const request = llmCalls.at(-1) as { system?: string, messages?: { content: { text?: string }[] }[] } | undefined
      expect(llmCalls.length).toBe(seen + 1)
      expect(request?.system).toContain('Chinese')
      expect(request?.messages?.[0]?.content?.[0]?.text).toContain(TERM)

      // Модель словарь не пишет: файл остался прежним, принять её работу может только человек.
      expect(await readFile(userFile(join(root!, 'engram')), 'utf8')).toBe(before)
    })

    it('без маршрута заполнение говорит, чего не хватает', { timeout: 60_000 }, async () => {
      const loaded = await loadComposition()
      const filled = await call(loaded.webServer.port, 'POST', '/api/engram/dictionary-fill', {
        set: 'messages',
        terms: [TERM],
      })
      expect(filled.status).toBe(500)
      expect((filled.json as { error: string }).error).toContain('routeOverride')
    })
  })

  describe('Схема баз: честные числа в registry и POST base-upgrade', () => {
    /** «Осиротевшая» проектная база: 24 hex в имени, как у реальных project-<hash>.db. */
    const STALE_DB = 'project-aaaaaaaaaaaaaaaaaaaaaaaa.db'

    it('registry отдаёт schemaVersion и полный memoriesCount старой базы; base-upgrade поднимает схему со снимком', { timeout: 60_000 }, async () => {
      const loaded = await loadComposition([], undefined, async (dbDir) => {
        // Осиротевшая база (рабочего для неё нет — плагин сам её не открывает):
        // именно такие строки панель показывала красными без действия.
        const store = await openEngramStore(join(dbDir, STALE_DB))
        await store.write({ scope: 'project', kind: 'fact', content: 'Память в старой базе', importance: 0.6 })
        await store.close()
        // Искусственно откатываем маркер версии до v13 (миграции 13→14→15 существуют).
        const { DatabaseSync } = await import('node:sqlite')
        const raw = new DatabaseSync(join(dbDir, STALE_DB))
        raw.prepare("UPDATE meta SET value = '13' WHERE key = 'schema_version'").run()
        raw.close()
      })
      const port = loaded.webServer.port

      const registry = await call(port, 'GET', '/api/engram/registry')
      expect(registry.status).toBe(200)
      const body = registry.json as {
        schemaCurrent: number
        bases: { file: string; schemaVersion: number | null; memoriesCount: number | null; state: string | null }[]
      }
      expect(body.schemaCurrent).toBe(15)
      const stale = body.bases.find(base => base.file === STALE_DB)!
      expect(stale.schemaVersion).toBe(13)
      // Полный счёт nodes: у старой базы rows области схемы мог бы выглядеть как потеря.
      expect(stale.memoriesCount).toBe(1)
      expect(stale.state).toBeNull()

      const upgraded = await call(port, 'POST', '/api/engram/base-upgrade', { file: STALE_DB })
      expect(upgraded.status).toBe(200)
      expect(upgraded.json).toEqual({ ok: true, file: STALE_DB, schemaVersion: 15, memoriesCount: 1 })
      // Перед миграцией остался snapshot `.pre-migration` (тот же путь, что у обычного открытия).
      expect(existsSync(join(root!, 'engram', `${STALE_DB}.pre-migration`))).toBe(true)

      // Идемпотентность: актуальная база открывается без миграций и тоже отвечает ok.
      const again = await call(port, 'POST', '/api/engram/base-upgrade', { file: STALE_DB })
      expect(again.status).toBe(200)
      expect(again.json).toMatchObject({ ok: true, file: STALE_DB, schemaVersion: 15 })
    })

    it('base-upgrade отвергает: чужое имя 400, неизвестная база 404, база новее плагина 409', { timeout: 60_000 }, async () => {
      const newerDb = 'project-bbbbbbbbbbbbbbbbbbbbbbbb.db'
      const loaded = await loadComposition([], undefined, async (dbDir) => {
        // shared.db создаём заранее: валидное имя из белого списка должно пройти отбор
        // перечисления (GET registry его видит) и открыться без миграций.
        const store = await openEngramStore(join(dbDir, 'shared.db'))
        await store.close()
        // База «новее плагина»: только meta с маркером v99 — открытие откажет.
        const { DatabaseSync } = await import('node:sqlite')
        const raw = new DatabaseSync(join(dbDir, newerDb))
        raw.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
        raw.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '99')").run()
        raw.close()
      })
      const port = loaded.webServer.port

      // Форма имени: пути и чужие файлы отсекаются до всякого поиска (400).
      const malformed = await call(port, 'POST', '/api/engram/base-upgrade', { file: '../user.db' })
      expect(malformed.status).toBe(400)
      const malformedMissing = await call(port, 'POST', '/api/engram/base-upgrade', {})
      expect(malformedMissing.status).toBe(400)

      // Правильная форма, но базы нет в перечислении реестра (404).
      const unknown = await call(port, 'POST', '/api/engram/base-upgrade', { file: 'project-cccccccccccccccccccccccc.db' })
      expect(unknown.status).toBe(404)
      expect((unknown.json as { error: string }).error).toBe('unknown base')

      // База новее плагина: отказ открытия → 409 с кодом хранилища.
      const newer = await call(port, 'POST', '/api/engram/base-upgrade', { file: newerDb })
      expect(newer.status).toBe(409)
      expect((newer.json as { code: string }).code).toBe('SCHEMA_INCOMPATIBLE')

      // Уже актуальная shared.db из белого списка: ok без миграций.
      const shared = await call(port, 'POST', '/api/engram/base-upgrade', { file: 'shared.db' })
      expect(shared.status).toBe(200)
      expect(shared.json).toMatchObject({ ok: true, file: 'shared.db', schemaVersion: 15 })
    })
  })

  it('GET 路由不为速览凭空建出 shared.db（打开不存在的 sqlite 文件会建库）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    // 全部走一遍：shared 缺席时各路由按空分部/哨兵跳过处理，状态码照常 200。
    for (const path of ['/api/engram/stats', '/api/engram/activity', '/api/engram/health', '/api/engram/telemetry', '/api/engram/log-info']) {
      expect((await call(port, 'GET', path)).status).toBe(200)
    }
    expect(existsSync(join(root!, 'engram', 'shared.db'))).toBe(false)

    // stats 的 shared 分部仍要在场（#19：选择器提供「共享」，parts 缺它就永远显示 0）——
    // 只是换成零分部而不是真开库。
    const stats = await call(port, 'GET', '/api/engram/stats')
    const sharedPart = (stats.json as { parts: { scope: string; stats: { total: number } }[] }).parts
      .find(part => part.scope === 'shared')
    expect(sharedPart?.stats.total).toBe(0)
    expect(existsSync(join(root!, 'engram', 'shared.db'))).toBe(false)
  })

/**
 * GET /api/engram/overview：面板总览首屏的聚合接口（六个 GET 并成一个请求）。
 * 三条护栏：分部 body 必须与原路由同源（防聚合接口与原路由各自漂移）、
 * 单分部失败不拖倒整体也不伪装成空数据、GET 只读不建库。
 */
describe('GET /api/engram/overview 聚合', () => {
  /** overview 各分部 ↔ 等价的原路由 query（overview 内部就是按这组 query 调同一份组装逻辑）。 */
  const ORIGINALS: readonly { part: string, path: (scope: string) => string, volatile?: readonly string[] }[] = [
    { part: 'stats', path: scope => `/api/engram/stats?scope=${scope}` },
    { part: 'telemetry', path: scope => `/api/engram/telemetry?days=182&scope=${scope}`, volatile: ['sinceMs', 'untilMs'] },
    { part: 'health', path: scope => `/api/engram/health?scope=${scope}`, volatile: ['evaluatedAt'] },
    { part: 'jobs', path: () => '/api/engram/jobs?limit=20' },
    { part: 'governance', path: scope => `/api/engram/governance?scope=${scope}&limit=50` },
    { part: 'profileBlock', path: scope => `/api/engram/profile-block?scope=${scope}` },
  ]
  const PART_NAMES = ['stats', 'telemetry', 'health', 'jobs', 'governance', 'profileBlock'] as const

  /** 抹掉两次调用各自 Date.now() 产生的字段后再比对：这些字段由同一份辅助函数生成，
   *  不可能单独漂移；其余字段必须逐个一致（只在场不比对等于没护栏）。 */
  function withoutVolatile(body: unknown, keys: readonly string[]): Record<string, unknown> {
    const copy = { ...(body as Record<string, unknown>) }
    for (const key of keys) delete copy[key]
    return copy
  }

  it('形状：六分部全部 ok:true；scope 缺省 = user', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    const overview = await call(port, 'GET', '/api/engram/overview')
    expect(overview.status).toBe(200)
    const body = overview.json as { scope: string, parts: Record<string, { ok: boolean, data?: unknown, error?: string }> }
    expect(body.scope).toBe('user')
    for (const name of PART_NAMES) {
      expect(body.parts[name]?.ok).toBe(true)
    }
  })

  it('等价性：六个分部与原路由（同 query）body 一致，user 与 project 两个 scope', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    for (const scope of ['user', 'project'] as const) {
      const overview = await call(port, 'GET', `/api/engram/overview?scope=${scope}`)
      expect(overview.status).toBe(200)
      const body = overview.json as { scope: string, parts: Record<string, { ok: boolean, data?: unknown, error?: string }> }
      expect(body.scope).toBe(scope)
      for (const name of PART_NAMES) {
        expect(body.parts[name]?.ok).toBe(true)
      }
      for (const entry of ORIGINALS) {
        const original = await call(port, 'GET', entry.path(scope))
        expect(original.status).toBe(200)
        const part = body.parts[entry.part] as { ok: boolean, data: unknown }
        if (entry.volatile === undefined) {
          expect(part.data).toEqual(original.json)
        } else {
          // 时间戳字段两边都在场且是数字（同源生成），数值比对时抹平。
          for (const key of entry.volatile) {
            expect(typeof (part.data as Record<string, unknown>)[key]).toBe('number')
            expect(typeof (original.json as Record<string, unknown>)[key]).toBe('number')
          }
          expect(withoutVolatile(part.data, entry.volatile)).toEqual(withoutVolatile(original.json, entry.volatile))
        }
      }
    }
  })

  it('部分失败不拖倒整体：shared.db 损坏时只有 stats 分部 ok:false，HTTP 仍 200', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition([], undefined, async (dbDir) => {
      // 损坏的共享库「在场但打不开」：stats 是唯一必然开全部三库的分部，它会失败；
      // 其余分部在 scope=user 下根本不碰 shared（telemetry 还会把逐库失败吸收进快照）。
      await writeFile(join(dbDir, 'shared.db'), 'this is not a sqlite database')
    })
    const port = loaded.webServer.port
    const overview = await call(port, 'GET', '/api/engram/overview?scope=user')
    expect(overview.status).toBe(200)
    const parts = (overview.json as { parts: Record<string, { ok: boolean, error?: string, data?: unknown }> }).parts
    expect(parts.stats?.ok).toBe(false)
    expect(typeof parts.stats?.error).toBe('string')
    expect(parts.stats?.error).not.toBe('')
    for (const name of ['telemetry', 'health', 'jobs', 'governance', 'profileBlock'] as const) {
      expect(parts[name]?.ok).toBe(true)
    }
  })

  it('GET overview 不为速览凭空建出 shared.db（GET 不建库）', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    const overview = await call(port, 'GET', '/api/engram/overview?scope=user')
    expect(overview.status).toBe(200)
    expect(existsSync(join(root!, 'engram', 'shared.db'))).toBe(false)
    // shared 缺席时 stats 分部仍要带零分部（与原路由同形），health 分部照常给分。
    const statsData = ((overview.json as { parts: Record<string, { data?: unknown }> }).parts.stats?.data ?? null) as
      { parts: { scope: string, stats: { total: number } }[] } | null
    expect(statsData?.parts.find(part => part.scope === 'shared')?.stats.total).toBe(0)
    const healthData = ((overview.json as { parts: Record<string, { data?: unknown }> }).parts.health?.data ?? null) as
      { overall: number, parts: { scope: string, score: number }[] } | null
    // health 分部带显式 scope：只评估该库（与原路由同语义），shared 缺席也不掺进来。
    expect(healthData?.parts.map(part => part.scope)).toEqual(['user'])
    expect(existsSync(join(root!, 'engram', 'shared.db'))).toBe(false)
  })

  it('非法 scope → 400 BAD_INPUT', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const port = loaded.webServer.port
    const bad = await call(port, 'GET', '/api/engram/overview?scope=banana')
    expect(bad.status).toBe(400)
    expect(bad.json).toMatchObject({ code: 'BAD_INPUT' })
    expect(typeof (bad.json as { error?: string }).error).toBe('string')
  })
})
