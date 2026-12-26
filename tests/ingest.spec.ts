import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACTIVITY_THRESHOLD, INGEST_DONE_OP, INGEST_FAILED_OP, INGEST_PENDING_OP, INGEST_SKIP_OP, activityScore, encodeTurnKey, ensureSessionSummary, ingestFinalTurn,
  ingestPreviousTurn, ingestWriteRouting, isChitchat, forbidsCapture, lastTurnNumber, lastTurnSlice, markPendingIngest,
  parseEntityMentions, parseFactMentions, parseIngestCandidates, previousTurnSlice, replayPendingIngests, salvageJsonArrayPrefix, throttleDecision,
  turnSlice, turnSignals, userTexts,
} from '../src/ingest/hook.ts'
import type { IngestRequestEventData } from '../src/ingest/hook.ts'
import { message } from '../src/i18n/messages.ts'
import { EngramError } from '../src/types.ts'
import type { LlmRoute } from '../src/llm/client.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'

let dir: string
let store: EngramStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-ingest-'))
  store = await openEngramStore(join(dir, 'user.db'))
})
afterEach(async () => {
  await store.close()
})

/** 会话事件构造器（形状对齐 harness 日志事件的运行时窄化视图）。 */
const turnStart = (turn: number) => ({ type: 'turn/start', data: { turn }, time: Date.now(), seq: turn * 100 })
const userMsg = (text: string, seq: number) => ({
  type: 'user/message',
  data: { content: [{ type: 'text', text }] },
  time: Date.now(),
  seq,
})
const pluginMsg = (text: string, seq: number, kind: string = 'plugin:time-context') => ({
  type: 'user/message',
  // kind 默认 v4 形状（producer-owned 前缀），传 'plugin' 可构造 v3 历史形状。
  data: { source: { kind, plugin: 'time-context' }, content: [{ type: 'text', text }] },
  time: Date.now(),
  seq,
})
const assistantMsg = (text: string, seq: number) => ({
  type: 'assistant/message',
  data: { content: [{ type: 'text', text }] },
  time: Date.now(),
  seq,
})
const toolCall = (callId: string, name: string, seq: number) => ({
  type: 'tool/call', data: { callId, name, arguments: '{}' }, time: Date.now(), seq,
})
const toolResult = (callId: string, seq: number) => ({
  type: 'tool/result', data: { callId, isError: false }, time: Date.now(), seq,
})
const routeHeader = (seq: number) => ({
  type: 'request/header',
  data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4-flash' } } },
  time: Date.now(),
  seq,
})

/** 长填充文本：把用户消息垫到 ≥150 字符（活动评分 userChars 满档 3 分）。 */
const PAD = '上下文填充。'.repeat(30)

/** 一轮「有实质活动」的上一轮事件（活动评分 6 分，越过摄取门槛）。 */
const substantiveTurn1 = () => [
  turnStart(1),
  userMsg(`我最喜欢 TypeScript。${PAD}`, 3),
  toolCall('c1', 'fs_read', 4),
  toolResult('c1', 5),
  toolCall('c2', 'web_search', 6),
  toolResult('c2', 7),
  assistantMsg('助手的完整回答', 8),
  routeHeader(9),
]

const VALID_LLM_OUTPUT = JSON.stringify([
  { content: '用户最喜欢的编程语言是 TypeScript', kind: 'preference', importance: 0.8 },
  { content: '用户在开发 dsh-engram 记忆插件', kind: 'fact', importance: 0.7 },
])

const baseDeps = (overrides?: Partial<Parameters<typeof ingestPreviousTurn>[0]>) => ({
  events: [...substantiveTurn1(), turnStart(2), userMsg('现在的问题', 200)],
  sessionId: 'sess-ingest-1',
  turn: 2,
  openStore: async () => store,
  embedder: Promise.resolve(undefined),
  mode: 'light' as const,
  routeOverride: undefined,
  call: async () => VALID_LLM_OUTPUT,
  logRequest: (_data: IngestRequestEventData) => undefined,
  signal: new AbortController().signal,
  ...overrides,
})

describe('previousTurnSlice', () => {
  it('不足两轮时为空', () => {
    expect(previousTurnSlice([turnStart(1), userMsg('x', 1)])).toHaveLength(0)
    expect(previousTurnSlice([])).toHaveLength(0)
  })

  it('切到最后一个 turn/start 之前的整轮', () => {
    const slice = previousTurnSlice([
      turnStart(1),
      userMsg('第一轮内容', 2),
      assistantMsg('第一轮回答', 3),
      turnStart(2),
      userMsg('第二轮内容', 200),
    ])
    expect(slice).toHaveLength(3)
  })
})

describe('ingestPreviousTurn', () => {
  it('light 模式从用户消息提取并写入，记录来源归属', async () => {
    const logged: IngestRequestEventData[] = []
    const outcome = await ingestPreviousTurn(baseDeps({
      logRequest: data => logged.push(data),
    }))
    expect(outcome.written).toBe(2)
    expect(outcome.skipped).toBeNull()
    expect(logged).toHaveLength(1)
    expect(logged[0]!.route).toEqual({ provider: 'deepseek', model: 'deepseek-v4-flash' })
    expect(logged[0]!.round).toBe(1)
    const rows = await store.topActive('user', 10)
    expect(rows.some(record => record.content === '用户最喜欢的编程语言是 TypeScript')).toBe(true)
    const withRound = rows.find(record => record.content === '用户在开发 dsh-engram 记忆插件')
    expect(withRound?.sourceSessionId).toBe('sess-ingest-1')
    expect(withRound?.sourceRound).toBe(1)
    expect(withRound?.sourceSeq).toBe(3)
    expect(withRound?.confidence).toBeCloseTo(0.3, 5)
  })

  it('light 模式不读助手消息、跳过插件注入快照', async () => {
    const seen: string[] = []
    await ingestPreviousTurn(baseDeps({
      events: [
        turnStart(1),
        pluginMsg('User memory profile (dsh-engram):', 2),
        userMsg(`真实用户输入。${PAD}`, 3),
        assistantMsg('助手长回答内容', 4),
        toolCall('c1', 'fs_read', 5),
        toolResult('c1', 6),
        toolCall('c2', 'web_search', 7),
        toolResult('c2', 8),
        routeHeader(9),
        turnStart(2),
        userMsg('现在的问题', 200),
      ],
      call: async params => {
        seen.push(params.userText)
        return JSON.stringify([{ content: '一条记忆', kind: 'fact', importance: 0.5 }])
      },
    }))
    expect(seen[0]).toContain('真实用户输入')
    expect(seen[0]).not.toContain('助手长回答内容')
    expect(seen[0]).not.toContain('User memory profile')
  })

  it('eager 模式包含助手消息', async () => {
    let userText = ''
    await ingestPreviousTurn(baseDeps({
      mode: 'eager',
      events: [
        turnStart(1),
        userMsg(`用户输入。${PAD}`, 2),
        assistantMsg('助手关键结论', 3),
        toolCall('c1', 'fs_read', 4),
        toolResult('c1', 5),
        toolCall('c2', 'web_search', 6),
        toolResult('c2', 7),
        routeHeader(8),
        turnStart(2),
        userMsg('现在的问题', 200),
      ],
      call: async params => {
        userText = params.userText
        return JSON.stringify([{ content: '来自助手的记忆', kind: 'fact', importance: 0.5 }])
      },
    }))
    expect(userText).toContain('助手关键结论')
  })

  it('日志无路由时跳过', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({
      events: [
        turnStart(1),
        userMsg(`内容。${PAD}`, 2),
        assistantMsg('回答内容', 3),
        toolCall('c1', 'fs_read', 4),
        toolResult('c1', 5),
        toolCall('c2', 'web_search', 6),
        toolResult('c2', 7),
        turnStart(2),
        userMsg('现在', 200),
      ],
    }))
    expect(outcome.skipped).toBe('no-route-in-log')
    expect(outcome.written).toBe(0)
  })

  it('LLM 输出不可解析时跳过', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({ call: async () => '这不是 JSON' }))
    expect(outcome.skipped).toBe('unparseable-output')
    expect(outcome.written).toBe(0)
  })

  it('空答案重试一次成功：第二次调用产出合法 JSON 并正常写入', async () => {
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => { calls += 1; return calls === 1 ? '' : VALID_LLM_OUTPUT },
    }))
    expect(calls).toBe(2)
    expect(outcome.written).toBe(2)
    expect(outcome.skipped).toBeNull()
  })

  it('空答案重试后仍为空：skipped 记 empty-answer', async () => {
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({ call: async () => { calls += 1; return '' } }))
    expect(calls).toBe(2)
    expect(outcome.skipped).toBe('empty-answer')
    expect(outcome.written).toBe(0)
  })

  it('非空不可解析不重试：前缀抢救失败直接记 unparseable-output', async () => {
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({ call: async () => { calls += 1; return '这不是 JSON' } }))
    expect(calls).toBe(1)
    expect(outcome.skipped).toBe('unparseable-output')
    expect(outcome.written).toBe(0)
  })

  it('路由覆盖优先于日志解析', async () => {
    const logged: IngestRequestEventData[] = []
    await ingestPreviousTurn(baseDeps({
      routeOverride: { provider: 'zai', model: 'glm-5.2' },
      logRequest: data => logged.push(data),
    }))
    expect(logged[0]!.route).toEqual({ provider: 'zai', model: 'glm-5.2' })
  })

  it('同批重复内容只写一次', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => JSON.stringify([
        { content: '同一条记忆', kind: 'fact', importance: 0.5 },
        { content: '同一条记忆', kind: 'fact', importance: 0.5 },
      ]),
    }))
    expect(outcome.written).toBe(1)
  })

  it('档位上限生效：light 最多 2 条', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({
      mode: 'light',
      call: async () => JSON.stringify([
        { content: '甲', kind: 'fact', importance: 0.5 },
        { content: '乙', kind: 'fact', importance: 0.5 },
        { content: '丙', kind: 'fact', importance: 0.5 },
      ]),
    }))
    expect(outcome.written).toBe(2)
  })

  it('幂等：同一 (sessionId, turn) 重复摄取直接跳过', async () => {
    const first = await ingestPreviousTurn(baseDeps())
    expect(first.written).toBe(2)
    const second = await ingestPreviousTurn(baseDeps())
    expect(second.skipped).toBe('already-ingested')
    expect(second.written).toBe(0)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(true)
    // 库里仍只有第一批（无重复写入）。
    expect((await store.topActive('user', 10)).length).toBe(2)
  })

  it('normal 与 disposed 路径互不重复：末轮已摄取后，恢复会话的上一轮摄取跳过', async () => {
    const events = [
      turnStart(1),
      userMsg('第一轮内容', 2),
      routeHeader(3),
      turnStart(2),
      userMsg('末轮内容', 200),
    ]
    // disposed 路径摄取末轮（turn 2）。
    const finalOutcome = await ingestPreviousTurn(baseDeps({ events, turn: 2, slice: 'last' }))
    expect(finalOutcome.written).toBe(2)
    // 会话恢复继续 turn 3，normal 路径要摄取的上一轮正是 turn 2 → 幂等跳过。
    const resumed = [...events, turnStart(3), userMsg('新一轮', 300)]
    const outcome = await ingestPreviousTurn(baseDeps({ events: resumed, turn: 3 }))
    expect(outcome.skipped).toBe('already-ingested')
    expect(outcome.written).toBe(0)
  })

  it('提取输出超预算（max-tokens）时对半切块重试，整轮收口为 done', async () => {
    const logged: IngestRequestEventData[] = []
    let calls = 0
    // 首次（全文）必超预算；切块后的调用返回合法候选。
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => {
        calls += 1
        if (calls === 1) {
          const error = new Error('max-tokens') as Error & { code?: string }
          error.code = 'LLM_MAX_TOKENS'
          throw error
        }
        return JSON.stringify([{ content: `切块候选 ${calls}`, kind: 'fact', importance: 0.7 }])
      },
      logRequest: data => { logged.push(data) },
    }))
    // 单段文本对半切后两块都产出候选并写入；整轮正常收口（done 键在，不再永久 pending）。
    expect(outcome.written).toBe(2)
    expect(outcome.skipped).toBeNull()
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(true)
    // 全文 1 次 + 两半各 1 次 = 3 次真实调用，且每次真实调用都记入会话日志。
    expect(calls).toBe(3)
    expect(logged).toHaveLength(calls)
  })

  it('空答案重试的第二次调用同样记入会话日志（model-visible ⟺ logged 补口）', async () => {
    const logged: IngestRequestEventData[] = []
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => {
        calls += 1
        return calls === 1 ? '' : VALID_LLM_OUTPUT
      },
      logRequest: data => { logged.push(data) },
    }))
    expect(outcome.written).toBe(2)
    // 重试请求与首次请求同文，同样必须先落日志。
    expect(logged).toHaveLength(2)
    expect(logged[1]!.userText).toBe(logged[0]!.userText)
  })

  it('多段文本超预算按段对半分块，各块独立提取', async () => {
    const logged: IngestRequestEventData[] = []
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      mode: 'eager',
      call: async () => {
        calls += 1
        if (calls === 1) {
          const error = new Error('max-tokens') as Error & { code?: string }
          error.code = 'LLM_MAX_TOKENS'
          throw error
        }
        return calls === 2
          ? JSON.stringify([{ content: '前半候选', kind: 'fact', importance: 0.7 }])
          : JSON.stringify([{ content: '后半候选', kind: 'fact', importance: 0.7 }])
      },
      logRequest: data => { logged.push(data) },
    }))
    expect(outcome.written).toBe(2)
    expect(logged).toHaveLength(3)
    // 全量请求在前，切块请求只含一半内容。
    expect(logged[0]!.userText.length).toBeGreaterThan(logged[1]!.userText.length)
  })

  it('最小粒度仍超预算：放弃该块（贡献 0 候选），整轮仍收口为 done', async () => {
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => {
        calls += 1
        const error = new Error('max-tokens') as Error & { code?: string }
        error.code = 'LLM_MAX_TOKENS'
        throw error
      },
    }))
    // 任何粒度都超预算 = 模型输出退化：切块放弃该块贡献 0 候选，整轮照常写 done 键收口
    // （不再永久 pending）；至少 2 次调用证明切块确实发生了。
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(outcome.written).toBe(0)
    expect(outcome.skipped).toBeNull()
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(true)
  })

  it('#42 回归:单段文本超预算按换行边界对半切（优先离中点最近的换行）', async () => {
    const logged: IngestRequestEventData[] = []
    // 三行单段文本（282 字符）：中点在 141，第 1 行末换行在 200（距 59）、第 2 行末换行在
    // 241（距 100）——切口必取更近的 200，两半正好是完整的第 1 行 / 第 2-3 行。
    const lineA = 'a'.repeat(200)
    const lineB = 'b'.repeat(40)
    const lineC = 'c'.repeat(40)
    const single = `${lineA}\n${lineB}\n${lineC}`
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      events: [
        turnStart(1),
        userMsg(single, 3),
        toolCall('c1', 'fs_read', 4),
        toolResult('c1', 5),
        toolCall('c2', 'web_search', 6),
        toolResult('c2', 7),
        assistantMsg('助手的完整回答', 8),
        routeHeader(9),
        turnStart(2),
        userMsg('现在的问题', 200),
      ],
      call: async (params) => {
        calls += 1
        if (calls === 1) {
          const error = new Error('max-tokens') as Error & { code?: string }
          error.code = 'LLM_MAX_TOKENS'
          throw error
        }
        // 首半恰好是完整的第 1 行；次半是第 2-3 行（切在换行处，行内容不断字）。
        return params.userText.includes(JSON.stringify([lineA]))
          ? JSON.stringify([{ content: '第一行候选', kind: 'fact', importance: 0.7 }])
          : JSON.stringify([{ content: '后两行候选', kind: 'fact', importance: 0.7 }])
      },
      logRequest: data => { logged.push(data) },
    }))
    expect(outcome.written).toBe(2)
    expect(outcome.skipped).toBeNull()
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(true)
    // 全文 1 次 + 两半各 1 次 = 3 次调用。
    expect(calls).toBe(3)
    // 两半边界即换行处：首半恰为第 1 行原文，次半恰为第 2-3 行原文（含中间换行）。
    expect(logged[1]!.userText).toContain(JSON.stringify([lineA]))
    expect(logged[2]!.userText).toContain(JSON.stringify([`${lineB}\n${lineC}`]))
  })
})

describe('摄取节流', () => {
  it('activityScore 四信号计分与封顶', () => {
    expect(activityScore({ userChars: 0, completedTurns: 0, toolResults: 0, toolNames: new Set() })).toBe(0)
    expect(activityScore({ userChars: 300, completedTurns: 1, toolResults: 10, toolNames: new Set(['a', 'b', 'c']) })).toBe(8)
    // userChars 封顶 3 分（150 字符即满档），toolResults 封顶 2 分（10 条即满档），多样性 1-2 种工具 1 分。
    expect(activityScore({ userChars: 150, completedTurns: 0, toolResults: 10, toolNames: new Set(['a', 'b']) })).toBe(6)
    expect(activityScore({ userChars: 149, completedTurns: 0, toolResults: 4, toolNames: new Set(['a']) })).toBe(3)
  })

  it('isChitchat 只匹配纯寒暄，forbidsCapture 匹配显式禁记', () => {
    expect(isChitchat('你好')).toBe(true)
    expect(isChitchat('Hello!')).toBe(true)
    expect(isChitchat('谢谢，辛苦了')).toBe(false)
    expect(isChitchat('你好，帮我看看这个报错')).toBe(false)
    expect(forbidsCapture('这些是临时调试信息，不要记住这一轮的内容')).toBe(true)
    expect(forbidsCapture('don\'t save that it is sensitive')).toBe(true)
    expect(forbidsCapture('请记住我的部署端口是 4000')).toBe(false)
  })

  it('throttleDecision：低活动/寒暄/禁记分别命中对应原因，实质轮放行', () => {
    // 低活动：短消息 + 无工具 + 无助手回复。
    const low = [turnStart(1), userMsg('我最喜欢 TypeScript', 2), turnStart(2)]
    expect(throttleDecision(low)).toBe('low-activity')
    // 寒暄：活动分足够（助手 1 + 10 次工具结果 2 + 3 种工具 2 = 5 分），但用户文本是纯问候。
    const greeting = [
      turnStart(1),
      userMsg('你好', 2),
      assistantMsg('你好！有什么可以帮你？', 3),
      toolCall('c1', 'fs_read', 4), toolResult('c1', 5),
      toolCall('c2', 'fs_read', 6), toolResult('c2', 7),
      toolCall('c3', 'web_search', 8), toolResult('c3', 9),
      toolCall('c4', 'shell_run', 10), toolResult('c4', 11),
      toolCall('c5', 'shell_run', 12), toolResult('c5', 13),
      toolCall('c6', 'shell_run', 14), toolResult('c6', 15),
      toolCall('c7', 'web_search', 16), toolResult('c7', 17),
      toolCall('c8', 'fs_read', 18), toolResult('c8', 19),
      toolCall('c9', 'web_search', 20), toolResult('c9', 21),
      toolCall('c10', 'fs_read', 22), toolResult('c10', 23),
      turnStart(2),
    ]
    expect(throttleDecision(greeting)).toBe('chitchat')
    // 禁记：活动分足够，用户显式要求不要记。
    const forbidden = [
      turnStart(1),
      userMsg(`临时调试输出，不要记住这些内容。${PAD}`, 2),
      assistantMsg('好的，已忽略。', 3),
      toolCall('c1', 'fs_read', 4), toolResult('c1', 5),
      toolCall('c2', 'web_search', 6), toolResult('c2', 7),
      turnStart(2),
    ]
    expect(throttleDecision(forbidden)).toBe('capture-forbidden')
    // 实质轮放行。
    expect(throttleDecision(substantiveTurn1())).toBeNull()
  })

  it('集成：低活动轮摄取直接跳过且不写库、不调 LLM', async () => {
    let called = 0
    const lowEvents = [turnStart(1), userMsg('我最喜欢 TypeScript', 2), turnStart(2), userMsg('现在的问题', 200)]
    const outcome = await ingestPreviousTurn(baseDeps({
      events: lowEvents,
      call: async () => { called += 1; return VALID_LLM_OUTPUT },
    }))
    expect(outcome.skipped).toBe('low-activity')
    expect(outcome.written).toBe(0)
    expect(called).toBe(0)
    expect(await store.topActive('user', 10)).toHaveLength(0)
    // issue #40：跳过要留下幂等标记——否则回填的「待处理」永远降不到零。
    const ops = await store.recentOps(10)
    expect(ops.some(op => op.op === 'ingest-skip' && op.targetId === 'low-activity')).toBe(true)
    // 第二次：按已处理直接跳过（skip 键 = 幂等键）。
    const again = await ingestPreviousTurn(baseDeps({
      events: lowEvents,
      call: async () => { called += 1; return VALID_LLM_OUTPUT },
    }))
    expect(again.skipped).toBe('already-ingested')
    expect(called).toBe(0)
  })

  it('活动门槛常量为 5（协议内定值）', () => {
    expect(ACTIVITY_THRESHOLD).toBe(5)
  })

  it('turnSignals 统计用户字符与工具信号，跳过插件注入快照', () => {
    const signals = turnSignals(substantiveTurn1())
    expect(signals.completedTurns).toBe(1)
    expect(signals.toolResults).toBe(2)
    expect(signals.toolNames).toEqual(new Set(['fs_read', 'web_search']))
    const withPlugin = turnSignals([pluginMsg('注入快照'.repeat(50), 1), ...substantiveTurn1()])
    expect(withPlugin.userChars).toBe(signals.userChars)
    // v3 历史形状 kind:'plugin' 同样被跳过（旧日志回放兼容）。
    const withLegacyPlugin = turnSignals([pluginMsg('注入快照'.repeat(50), 1, 'plugin'), ...substantiveTurn1()])
    expect(withLegacyPlugin.userChars).toBe(signals.userChars)
  })
})

describe('末轮切片', () => {
  it('lastTurnSlice 切最后一个 turn/start 到日志末尾', () => {
    const slice = lastTurnSlice([
      turnStart(1),
      userMsg('第一轮', 2),
      turnStart(2),
      userMsg('末轮', 200),
      assistantMsg('末轮回答', 201),
    ])
    expect(slice).toHaveLength(3)
    expect(slice[0]!.type).toBe('turn/start')
    expect(lastTurnSlice([userMsg('无轮次', 1)])).toHaveLength(0)
  })

  it('turnSlice 切指定轮次到下一轮边界', () => {
    const events = [
      turnStart(1),
      userMsg('第一轮', 2),
      turnStart(2),
      userMsg('第二轮', 200),
      turnStart(3),
      userMsg('第三轮', 300),
    ]
    expect(turnSlice(events, 2)).toHaveLength(2)
    expect(turnSlice(events, 3)).toHaveLength(2)
    expect(turnSlice(events, 9)).toHaveLength(0)
  })

  it('事件源不可用（undefined）时按空日志处理，不抛 TypeError', () => {
    // 会话 dispose 后事件源已 detach，宿主可能给不出日志：此处曾抛 TypeError，
    // 从 fire-and-forget 的 disposed 观察器逃逸成未处理 rejection，被宿主 fail-loud 当致命错误退出进程。
    expect(lastTurnSlice(undefined as never)).toHaveLength(0)
    expect(previousTurnSlice(undefined as never)).toHaveLength(0)
    expect(lastTurnNumber(undefined as never)).toBeUndefined()
    expect(turnSlice(undefined as never, 1)).toHaveLength(0)
  })
})

describe('ingestFinalTurn', () => {
  const finalEvents = [
    turnStart(1),
    userMsg('第一轮', 2),
    routeHeader(3),
    turnStart(2),
    userMsg('末轮用户输入', 200),
  ]

  it('摄取末轮并写 done 键', async () => {
    const outcome = await ingestFinalTurn(baseDeps({ events: finalEvents, turn: 2 }))
    expect(outcome?.written).toBe(2)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 2))).toBe(true)
  })

  it('超时/失败落 pending 键，不抛出', async () => {
    const outcome = await ingestFinalTurn(baseDeps({
      events: finalEvents,
      turn: 2,
      call: ({ signal }) => new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')))
      }),
      signal: AbortSignal.timeout(50),
    }))
    expect(outcome).toBeNull()
    expect(await store.hasAudit(INGEST_PENDING_OP, encodeTurnKey('sess-ingest-1', 2))).toBe(true)
    // 重复失败不重复落 pending。
    await markPendingIngest(store, 'sess-ingest-1', 2)
    expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(1)
  })

  it.each([
    ['empty-answer', async () => ''],
    ['unparseable-output', async () => 'not-json'],
  ])('结果型可重试失败 %s 落 pending，恢复后 done 且重复执行不重写', async (reason, call) => {
    const outcome = await ingestFinalTurn(baseDeps({ events: finalEvents, turn: 2, call }))
    expect(outcome?.skipped).toBe(reason)
    expect(await store.hasAudit(INGEST_PENDING_OP, encodeTurnKey('sess-ingest-1', 2))).toBe(true)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 2))).toBe(false)

    const recovered = await ingestFinalTurn(baseDeps({ events: finalEvents, turn: 2 }))
    expect(recovered?.written).toBe(2)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 2))).toBe(true)
    const again = await ingestFinalTurn(baseDeps({ events: finalEvents, turn: 2 }))
    expect(again?.skipped).toBe('already-ingested')
    expect(await store.topActive('user', 10)).toHaveLength(2)
  })

  it('所有候选异常失败也落 pending，而不是洗成成功零写入', async () => {
    const broken = new Proxy(store, {
      get: (target, property, receiver) => {
        if (property === 'write') return async () => { throw new Error('database temporarily unavailable') }
        const value = Reflect.get(target, property, receiver) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as EngramStore
    const outcome = await ingestFinalTurn(baseDeps({
      events: finalEvents,
      turn: 2,
      openStore: async () => broken,
      openAuditStore: async () => store,
    }))
    expect(outcome?.skipped).toBe('all-candidates-failed')
    expect(await store.hasAudit(INGEST_PENDING_OP, encodeTurnKey('sess-ingest-1', 2))).toBe(true)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 2))).toBe(false)
  })

  it('确定性无内容跳过不落 pending', async () => {
    const outcome = await ingestFinalTurn(baseDeps({ events: [turnStart(1), routeHeader(2)], turn: 1 }))
    expect(outcome?.skipped).toBe('no-user-content')
    expect(await store.hasAudit(INGEST_PENDING_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(false)
  })

  it('无 turn/start 时不摄取也不落 pending', async () => {
    const outcome = await ingestFinalTurn(baseDeps({ events: [userMsg('孤儿消息', 1)] }))
    expect(outcome).toBeNull()
    expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(0)
  })

  it('窗口关闭取消（finish 以 ABORTED 结束）：静默保留 pending，不告警、不写失败行（#81）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const outcome = await ingestFinalTurn(baseDeps({
        events: finalEvents,
        turn: 2,
        call: async () => {
          throw Object.assign(new Error('Request was aborted'), { code: 'ABORTED' })
        },
      }))
      expect(outcome).toBeNull()
      expect(await store.hasAudit(INGEST_PENDING_OP, encodeTurnKey('sess-ingest-1', 2))).toBe(true)
      expect(await store.listAuditDetails(INGEST_FAILED_OP)).toHaveLength(0)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('取消（ABORT_ERR / AbortError）同样静默，不落失败行', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const outcome = await ingestFinalTurn(baseDeps({
        events: finalEvents,
        turn: 2,
        call: async () => {
          throw Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' })
        },
      }))
      expect(outcome).toBeNull()
      expect(await store.listAuditDetails(INGEST_FAILED_OP)).toHaveLength(0)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('事件源不可用（undefined）时静默返回 null：不抛、不落 pending', async () => {
    // dispose 后事件源已 detach：既拿不到末轮内容也拿不到轮次号，无法建 pending 键，只跳过。
    // 关键契约是「不 reject」——逃逸的 rejection 会让宿主 fail-loud 直接退出进程。
    const outcome = await ingestFinalTurn(baseDeps({ events: undefined as never }))
    expect(outcome).toBeNull()
    expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(0)
  })

  it.each(['model_not_found', 'MODEL_NOT_FOUND', 'UNKNOWN_MODEL'])(
    '热路径遇到 %s：写终态 skip 并清除 pending，保留 ingest-failed 失败行且后续不再重放（#84）',
    async (code) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        let calls = 0
        const outcome = await ingestFinalTurn(baseDeps({
          events: finalEvents,
          turn: 2,
          call: async () => {
            calls += 1
            throw Object.assign(new Error(`model stale-id rejected (${code})`), { code })
          },
        }))
        const key = encodeTurnKey('sess-ingest-1', 2)
        expect(outcome).toBeNull()
        expect(calls).toBe(1)
        expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(false)
        expect(await store.hasAudit(INGEST_SKIP_OP, key)).toBe(true)
        expect(await store.hasAudit(INGEST_DONE_OP, key)).toBe(false)
        // 失败行可观测性必须保留：跳过重试不能隐藏 Ops 日志里的失败记录。
        const failed = (await store.listAuditDetails(INGEST_FAILED_OP)).map(detail => JSON.parse(detail) as Record<string, unknown>)
        expect(failed).toHaveLength(1)
        expect(failed[0]).toMatchObject({ turn: 2, reason: 'call-error', code })
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls[0]?.[0]).not.toBe(message('llm.warnFinalIngestFailed'))

        // 即使再次尝试登记 pending 或运行重放，也不会再发起任何 aux 调用。
        await markPendingIngest(store, 'sess-ingest-1', 2)
        expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(false)
        const replayed = await replayPendingIngests({
          openStore: async () => store,
          resolveSession: async () => ({ events: finalEvents }),
          resolveStore: async () => store,
          embedder: Promise.resolve(undefined),
          mode: 'light',
          routeOverride: undefined,
          call: async () => { calls += 1; return VALID_LLM_OUTPUT },
          logRequest: () => undefined,
          signal: new AbortController().signal,
        })
        expect(replayed).toEqual({ replayed: 0, kept: 0 })
        expect(calls).toBe(1)
      } finally {
        warn.mockRestore()
      }
    },
  )

  it('末轮调用取消后才收到失效模型错误：保留 pending，不把中止写成终态（#81/#84）', async () => {
    const controller = new AbortController()
    await ingestFinalTurn(baseDeps({
      events: finalEvents,
      turn: 2,
      signal: controller.signal,
      call: async () => {
        controller.abort()
        throw Object.assign(new Error('late response'), { code: 'UNKNOWN_MODEL' })
      },
    }))
    const key = encodeTurnKey('sess-ingest-1', 2)
    expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(true)
    expect(await store.hasAudit(INGEST_SKIP_OP, key)).toBe(false)
    expect(await store.listAuditDetails(INGEST_FAILED_OP)).toHaveLength(0)
  })

  it('热路径遇到瞬态错误（RATE_LIMIT）或无 code 的消息：保留 pending 以供下个会话重放（#84）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await ingestFinalTurn(baseDeps({
        events: finalEvents,
        sessionId: 'sess-transient-rate',
        turn: 2,
        call: async () => { throw Object.assign(new Error('429 rate limited'), { code: 'RATE_LIMIT' }) },
      }))
      expect(await store.hasAudit(INGEST_PENDING_OP, encodeTurnKey('sess-transient-rate', 2))).toBe(true)
      expect(await store.hasAudit(INGEST_SKIP_OP, encodeTurnKey('sess-transient-rate', 2))).toBe(false)

      // 仅错误消息含 model_not_found 字符串但没有结构化 code：按普通可重试错误处理。
      await ingestFinalTurn(baseDeps({
        events: finalEvents,
        sessionId: 'sess-message-only',
        turn: 2,
        call: async () => { throw new Error('model_not_found in freeform message only') },
      }))
      expect(await store.hasAudit(INGEST_PENDING_OP, encodeTurnKey('sess-message-only', 2))).toBe(true)
      expect(await store.hasAudit(INGEST_SKIP_OP, encodeTurnKey('sess-message-only', 2))).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  it('热路径遇到嵌套 failure.code=model_not_found（无顶层 code）：同样终态跳过且失败行记入 code（#84）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const outcome = await ingestFinalTurn(baseDeps({
        events: finalEvents,
        sessionId: 'sess-nested-failure',
        turn: 2,
        call: async () => {
          throw Object.assign(new Error('nested failure model missing'), { failure: { code: 'model_not_found' } })
        },
      }))
      const key = encodeTurnKey('sess-nested-failure', 2)
      expect(outcome).toBeNull()
      expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(false)
      expect(await store.hasAudit(INGEST_SKIP_OP, key)).toBe(true)
      const failed = (await store.listAuditDetails(INGEST_FAILED_OP)).map(detail => JSON.parse(detail) as Record<string, unknown>)
      expect(failed).toHaveLength(1)
      expect(failed[0]).toMatchObject({ turn: 2, reason: 'call-error', code: 'model_not_found' })
    } finally {
      warn.mockRestore()
    }
  })

  it('旧日志路由命中 model_not_found 时，仅对同 provider 的 live 路由重试一次并记录两次实际路由（#84）', async () => {
    const calls: { provider: string; model: string }[] = []
    const logged: IngestRequestEventData[] = []
    const outcome = await ingestPreviousTurn(baseDeps({
      fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
      logRequest: data => logged.push(data),
      call: async ({ route }) => {
        calls.push(route)
        if (route.model === 'deepseek-v4-flash') throw Object.assign(new Error('old model'), { code: 'MODEL_NOT_FOUND' })
        return VALID_LLM_OUTPUT
      },
    }))
    expect(outcome.skipped).toBeNull()
    expect(calls).toEqual([
      { provider: 'deepseek', model: 'deepseek-v4-flash' },
      { provider: 'deepseek', model: 'deepseek-v4' },
    ])
    expect(logged.map(entry => entry.route)).toEqual(calls)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(true)
  })

  it('fallback 自身再次 model_not_found 时不超过一次重试，显式 override 仍只用指定路由（#84）', async () => {
    const retryCalls: LlmRoute[] = []
    await expect(ingestPreviousTurn(baseDeps({
      fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
      call: async ({ route }) => {
        retryCalls.push(route)
        throw Object.assign(new Error('both models missing'), { code: 'MODEL_NOT_FOUND' })
      },
    }))).rejects.toThrow('both models missing')
    expect(retryCalls).toEqual([
      { provider: 'deepseek', model: 'deepseek-v4-flash' },
      { provider: 'deepseek', model: 'deepseek-v4' },
    ])

    const overrideCalls: LlmRoute[] = []
    await expect(ingestPreviousTurn(baseDeps({
      routeOverride: { provider: 'zai', model: 'glm-4.5-air' },
      fallbackRoute: { provider: 'zai', model: 'glm-4.5-flash' },
      call: async ({ route }) => {
        overrideCalls.push(route)
        throw Object.assign(new Error('override model missing'), { code: 'MODEL_NOT_FOUND' })
      },
    }))).rejects.toThrow('override model missing')
    expect(overrideCalls).toEqual([{ provider: 'zai', model: 'glm-4.5-air' }])
  })

  it('没有 live 路由服务时不改变旧行为，model_not_found 只调用一次', async () => {
    const calls: LlmRoute[] = []
    await expect(ingestPreviousTurn(baseDeps({
      call: async ({ route }) => {
        calls.push(route)
        throw Object.assign(new Error('model missing'), { code: 'MODEL_NOT_FOUND' })
      },
    }))).rejects.toThrow('model missing')
    expect(calls).toEqual([{ provider: 'deepseek', model: 'deepseek-v4-flash' }])
  })

  it('live 路由未变化时不重复调用，且跨 provider 不自动发送会话内容', async () => {
    const cases: { fallbackRoute: LlmRoute; expected: number }[] = [
      { fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4-flash' }, expected: 1 },
      { fallbackRoute: { provider: 'zai', model: 'glm-4.5-air' }, expected: 1 },
    ]
    for (const testCase of cases) {
      const calls: LlmRoute[] = []
      await expect(ingestPreviousTurn(baseDeps({
        fallbackRoute: testCase.fallbackRoute,
        call: async ({ route }) => {
          calls.push(route)
          throw Object.assign(new Error('model missing'), { code: 'MODEL_NOT_FOUND' })
        },
      }))).rejects.toThrow('model missing')
      expect(calls).toHaveLength(testCase.expected)
      expect(calls[0]).toEqual({ provider: 'deepseek', model: 'deepseek-v4-flash' })
    }
  })

  it('瞬态错误不触发 fallback，且 fallback 遇瞬态错误时保留 pending 可重试（#84）', async () => {
    // 1. 主路由报 RATE_LIMIT：不切 fallback，保留 pending 待下次重试。
    const primaryTransientCalls: LlmRoute[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await ingestFinalTurn(baseDeps({
        sessionId: 'sess-primary-transient',
        fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
        call: async ({ route }) => {
          primaryTransientCalls.push(route)
          throw Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT' })
        },
      }))
      const key1 = encodeTurnKey('sess-primary-transient', 2)
      expect(primaryTransientCalls).toEqual([{ provider: 'deepseek', model: 'deepseek-v4-flash' }])
      expect(await store.hasAudit(INGEST_PENDING_OP, key1)).toBe(true)
      expect(await store.hasAudit(INGEST_SKIP_OP, key1)).toBe(false)

      // 2. 主路由报 model_not_found → 同 provider fallback 报 RATE_LIMIT → 不落终态 skip，保留 pending。
      const fallbackTransientCalls: LlmRoute[] = []
      await ingestFinalTurn(baseDeps({
        sessionId: 'sess-fallback-transient',
        fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
        call: async ({ route }) => {
          fallbackTransientCalls.push(route)
          if (route.model === 'deepseek-v4-flash') throw Object.assign(new Error('stale model'), { code: 'MODEL_NOT_FOUND' })
          throw Object.assign(new Error('temporary 429'), { code: 'RATE_LIMIT' })
        },
      }))
      const key2 = encodeTurnKey('sess-fallback-transient', 2)
      expect(fallbackTransientCalls).toEqual([
        { provider: 'deepseek', model: 'deepseek-v4-flash' },
        { provider: 'deepseek', model: 'deepseek-v4' },
      ])
      expect(await store.hasAudit(INGEST_PENDING_OP, key2)).toBe(true)
      expect(await store.hasAudit(INGEST_SKIP_OP, key2)).toBe(false)

      // 3. 主路由与 fallback 都报 model_not_found → 终态 skip 并清 pending。
      const bothMissingCalls: LlmRoute[] = []
      await ingestFinalTurn(baseDeps({
        sessionId: 'sess-both-missing',
        fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
        call: async ({ route }) => {
          bothMissingCalls.push(route)
          throw Object.assign(new Error(`missing ${route.model}`), { code: 'MODEL_NOT_FOUND' })
        },
      }))
      const key3 = encodeTurnKey('sess-both-missing', 2)
      expect(bothMissingCalls).toEqual([
        { provider: 'deepseek', model: 'deepseek-v4-flash' },
        { provider: 'deepseek', model: 'deepseek-v4' },
      ])
      expect(await store.hasAudit(INGEST_PENDING_OP, key3)).toBe(false)
      expect(await store.hasAudit(INGEST_SKIP_OP, key3)).toBe(true)
      const failed = (await store.listAuditDetails(INGEST_FAILED_OP)).map(d => JSON.parse(d) as Record<string, unknown>)
      const bothMissingFailed = failed.filter(row => typeof row.error === 'string' && row.error.startsWith('missing '))
      expect(bothMissingFailed.map(row => row.route)).toEqual([
        { provider: 'deepseek', model: 'deepseek-v4-flash' },
        { provider: 'deepseek', model: 'deepseek-v4' },
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('fallback 返回空答案时不再二次调用 fallback 路由，且保留 pending 可重试（#84）', async () => {
    const calls: LlmRoute[] = []
    const outcome = await ingestFinalTurn(baseDeps({
      sessionId: 'sess-fallback-empty',
      fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
      call: async ({ route }) => {
        calls.push(route)
        if (route.model === 'deepseek-v4-flash') throw Object.assign(new Error('stale'), { code: 'MODEL_NOT_FOUND' })
        return ''
      },
    }))
    const key = encodeTurnKey('sess-fallback-empty', 2)
    expect(outcome?.skipped).toBe('empty-answer')
    expect(calls).toEqual([
      { provider: 'deepseek', model: 'deepseek-v4-flash' },
      { provider: 'deepseek', model: 'deepseek-v4' },
    ])
    expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(true)
    expect(await store.hasAudit(INGEST_SKIP_OP, key)).toBe(false)
  })

  it('signal 已中止时即便抛出 model_not_found 也不触发 fallback 重试（#84）', async () => {
    const controller = new AbortController()
    const calls: LlmRoute[] = []
    await expect(ingestPreviousTurn(baseDeps({
      signal: controller.signal,
      fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
      call: async ({ route }) => {
        calls.push(route)
        controller.abort()
        throw Object.assign(new Error('late model_not_found after abort'), { code: 'MODEL_NOT_FOUND' })
      },
    }))).rejects.toThrow('late model_not_found after abort')
    expect(calls).toEqual([{ provider: 'deepseek', model: 'deepseek-v4-flash' }])
  })
})

describe('ensureSessionSummary', () => {
  const summaryEvents = [
    turnStart(1),
    userMsg('帮我排查部署失败的问题', 2),
    assistantMsg('定位到是环境变量缺失，修复后部署成功', 3),
    routeHeader(4),
  ]

  const summaryDeps = (overrides?: Partial<Parameters<typeof ensureSessionSummary>[0]>) => ({
    events: summaryEvents,
    sessionId: 'sess-ingest-1',
    openStore: async () => store,
    call: async () => '围绕部署排查修复环境变量缺失的一场会话',
    logRequest: (_data: IngestRequestEventData) => undefined,
    mode: 'light' as const,
    routeOverride: undefined,
    signal: new AbortController().signal,
    round: 1,
    ...overrides,
  })

  it('生成摘要落库，请求日志挂在给定轮次上', async () => {
    const logged: IngestRequestEventData[] = []
    await ensureSessionSummary(summaryDeps({ logRequest: data => logged.push(data) }))
    expect(await store.getSessionSummary('sess-ingest-1')).toBe('围绕部署排查修复环境变量缺失的一场会话')
    expect(logged).toHaveLength(1)
    expect(logged[0]?.round).toBe(1)
    expect(logged[0]?.maxTokens).toBe(160)
    expect(logged[0]?.mode).toBe('light')
  })

  it('已有摘要时幂等跳过，不再起 LLM 调用', async () => {
    await store.setSessionSummary('sess-ingest-1', '既有摘要')
    let calls = 0
    await ensureSessionSummary(summaryDeps({ call: async () => { calls += 1; return '新摘要' } }))
    expect(calls).toBe(0)
    expect(await store.getSessionSummary('sess-ingest-1')).toBe('既有摘要')
  })

  it('摘要命中 model_not_found 时仅对同 provider 的 live 路由重试，并记录实际路由', async () => {
    const calls: LlmRoute[] = []
    const logged: IngestRequestEventData[] = []
    await ensureSessionSummary(summaryDeps({
      fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
      logRequest: data => logged.push(data),
      call: async ({ route }) => {
        calls.push(route)
        if (route.model === 'deepseek-v4-flash') throw Object.assign(new Error('stale summary model'), { code: 'MODEL_NOT_FOUND' })
        return '切换模型后完成部署排查摘要'
      },
    }))
    expect(await store.getSessionSummary('sess-ingest-1')).toBe('切换模型后完成部署排查摘要')
    expect(calls).toEqual([
      { provider: 'deepseek', model: 'deepseek-v4-flash' },
      { provider: 'deepseek', model: 'deepseek-v4' },
    ])
    expect(logged.map(entry => entry.route)).toEqual(calls)
  })

  it('摘要拒绝跨 provider、未变化路由和显式覆盖下的 fallback（#84）', async () => {
    for (const overrides of [
      { fallbackRoute: { provider: 'zai', model: 'glm-4.5' } },
      { fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4-flash' } },
      { routeOverride: { provider: 'deepseek', model: 'pinned-model' }, fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' } },
    ]) {
      const calls: LlmRoute[] = []
      await ensureSessionSummary(summaryDeps({
        ...overrides,
        call: async ({ route }) => {
          calls.push(route)
          throw Object.assign(new Error('missing'), { code: 'MODEL_NOT_FOUND' })
        },
      }))
      expect(calls).toHaveLength(1)
    }
    expect(await store.getSessionSummary('sess-ingest-1')).toBeUndefined()
  })

  it('LLM 失败静默：不抛出、不写摘要', async () => {
    await ensureSessionSummary(summaryDeps({ call: async () => { throw new Error('限流') } }))
    expect(await store.getSessionSummary('sess-ingest-1')).toBeUndefined()
  })

  it('无可用路由或整场无对话文本（仅插件注入快照）时跳过', async () => {
    let calls = 0
    const counting = async (): Promise<string> => { calls += 1; return '不应发生' }
    // 无 routeHeader 且无路由覆盖：路由解析失败跳过。
    await ensureSessionSummary(summaryDeps({ events: [turnStart(1), userMsg('你好', 2)], call: counting }))
    // 只有插件注入快照：对话文本为空跳过。
    await ensureSessionSummary(summaryDeps({ events: [turnStart(1), pluginMsg('系统上下文', 2)], call: counting }))
    expect(calls).toBe(0)
    expect(await store.getSessionSummary('sess-ingest-1')).toBeUndefined()
  })
})

describe('ingestWriteRouting', () => {
  const openProject = async () => store
  const openScope = async () => store

  it('有 cwd：默认项目宫殿、逐条采纳模型 scope，user 落按作用域解析的分库', async () => {
    const routing = ingestWriteRouting('/repo/x', openProject, openScope)
    expect(routing.writeScope).toBe('project')
    expect(routing.perCandidateScope).toBe(true)
    expect(await routing.resolveStore!('project')).toBe(store)
    expect(await routing.resolveStore!('user')).toBe(store)
  })

  it('无 cwd：只能进私人宫殿，关掉逐条判定（否则 project 标记落 user 库后检索不可见）', () => {
    expect(ingestWriteRouting(undefined, openProject, openScope)).toEqual({ writeScope: 'user', perCandidateScope: false })
    expect(ingestWriteRouting('', openProject, openScope)).toEqual({ writeScope: 'user', perCandidateScope: false })
  })
})

describe('逐条判宫殿（写入分库路由）', () => {
  it('采纳模型 scope：project 落项目库、user 落私人库；幂等键固定在审计库', async () => {
    const projectStore = await openEngramStore(join(dir, 'routed-project.db'))
    try {
      const outcome = await ingestPreviousTurn(baseDeps({
        perCandidateScope: true,
        writeScope: 'project',
        resolveStore: async scope => (scope === 'project' ? projectStore : store),
        openAuditStore: async () => store,
        call: async () => JSON.stringify([
          { content: '项目约定：提交信息用中文', kind: 'decision', scope: 'project', importance: 0.7 },
          { content: '用户偏好简体中文回复', kind: 'preference', scope: 'user', importance: 0.8 },
        ]),
      }))
      expect(outcome.written).toBe(2)
      const project = await projectStore.topActive('project', 10)
      expect(project.map(record => record.content)).toEqual(['项目约定：提交信息用中文'])
      expect(project[0]?.scope).toBe('project')
      const personal = await store.topActive('user', 10)
      expect(personal.map(record => record.content)).toContain('用户偏好简体中文回复')
      // 幂等键是会话级的：只落审计库（这里就是写入 user 库所用的那个库），不落写入库。
      expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(true)
      expect(await projectStore.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(false)
    } finally {
      await projectStore.close()
    }
  })

  it('模型 scope 非法（shared）或缺失时回退默认作用域', async () => {
    const projectStore = await openEngramStore(join(dir, 'routed-project-2.db'))
    try {
      const outcome = await ingestPreviousTurn(baseDeps({
        perCandidateScope: true,
        writeScope: 'project',
        resolveStore: async () => projectStore,
        call: async () => JSON.stringify([
          { content: '非法 scope 的候选', kind: 'fact', scope: 'shared', importance: 0.5 },
          { content: '缺 scope 的候选', kind: 'fact', importance: 0.5 },
        ]),
      }))
      expect(outcome.written).toBe(2)
      expect(await projectStore.topActive('project', 10)).toHaveLength(2)
    } finally {
      await projectStore.close()
    }
  })

  it('perCandidateScope 关闭（历史回填的旧口径）时模型 scope 不生效', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({
      perCandidateScope: false,
      writeScope: 'user',
      call: async () => JSON.stringify([{ content: '模型标了 project 但被忽略', kind: 'fact', scope: 'project' }]),
    }))
    expect(outcome.written).toBe(1)
    expect((await store.topActive('user', 10)).some(record => record.content === '模型标了 project 但被忽略')).toBe(true)
  })
})

describe('replayPendingIngests', () => {
  const replayDeps = (overrides?: Partial<Parameters<typeof replayPendingIngests>[0]>) => ({
    openStore: async () => store,
    resolveSession: async () => undefined,
    resolveStore: async () => store,
    embedder: Promise.resolve(undefined),
    mode: 'light' as const,
    routeOverride: undefined,
    call: async () => VALID_LLM_OUTPUT,
    logRequest: (_data: IngestRequestEventData) => undefined,
    signal: new AbortController().signal,
    ...overrides,
  })

  const pendingEvents = [
    turnStart(1),
    userMsg('旧会话第一轮', 2),
    routeHeader(3),
    turnStart(2),
    userMsg('旧会话末轮输入', 200),
  ]

  it('重放补做：摄取写入、pending 出队、done 落键', async () => {
    await markPendingIngest(store, 'sess-old', 2)
    const outcome = await replayPendingIngests(replayDeps({
      resolveSession: async sessionId => (sessionId === 'sess-old' ? { events: pendingEvents } : undefined),
    }))
    expect(outcome).toEqual({ replayed: 1, kept: 0 })
    expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(0)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-old', 2))).toBe(true)
    const rows = await store.topActive('user', 10)
    expect(rows.some(record => record.sourceSessionId === 'sess-old' && record.sourceRound === 2)).toBe(true)
    // 再次重放：pending 已出队，无动作。
    expect(await replayPendingIngests(replayDeps())).toEqual({ replayed: 0, kept: 0 })
  })

  it('按待补做会话自己的 cwd 落项目库（补做同样逐条判宫殿）', async () => {
    const projectStore = await openEngramStore(join(dir, 'replay-project.db'))
    try {
      await markPendingIngest(store, 'sess-proj', 2)
      const outcome = await replayPendingIngests(replayDeps({
        resolveSession: async sessionId => (sessionId === 'sess-proj' ? { events: pendingEvents, cwd: '/repo/x' } : undefined),
        resolveStore: async () => projectStore,
      }))
      expect(outcome).toEqual({ replayed: 1, kept: 0 })
      // 幂等键仍在审计库（user 库），记忆落该项目库。
      expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-proj', 2))).toBe(true)
      expect(await projectStore.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-proj', 2))).toBe(false)
      const rows = await projectStore.topActive('project', 10)
      expect(rows.some(record => record.sourceSessionId === 'sess-proj' && record.sourceRound === 2)).toBe(true)
    } finally {
      await projectStore.close()
    }
  })

  it('事件源不可得的 pending 保留到下次', async () => {
    await markPendingIngest(store, 'sess-gone', 3)
    const outcome = await replayPendingIngests(replayDeps())
    expect(outcome).toEqual({ replayed: 0, kept: 1 })
    expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(1)
  })

  it.each([
    { code: 'ABORTED' },
    { name: 'AbortError', code: 'UNKNOWN_MODEL' },
  ])('重放遇取消（$code）：保留 pending 且不按失败告警（#81/#84）', async (fields) => {
    await markPendingIngest(store, 'sess-old', 2)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const outcome = await replayPendingIngests(replayDeps({
        resolveSession: async sessionId => (sessionId === 'sess-old' ? { events: pendingEvents } : undefined),
        call: async () => {
          throw Object.assign(new Error('Request was aborted'), fields)
        },
      }))
      expect(outcome).toEqual({ replayed: 0, kept: 1 })
      expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(1)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('已有 done 标记或键损坏的 pending 直接出队', async () => {
    await markPendingIngest(store, 'sess-done', 1)
    await store.audit(INGEST_DONE_OP, 'sess-done', encodeTurnKey('sess-done', 1))
    await store.audit(INGEST_PENDING_OP, 'BROKEN', '没有分隔符的坏键')
    const outcome = await replayPendingIngests(replayDeps())
    expect(outcome).toEqual({ replayed: 0, kept: 0 })
    expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(0)
  })

  it('已有 skip 标记的残留 pending 在重放入口直接出队，不再加载会话或调用 LLM（#84）', async () => {
    const key = encodeTurnKey('sess-skipped', 2)
    await store.audit(INGEST_PENDING_OP, 'sess-skipped', key)
    await store.audit(INGEST_SKIP_OP, 'model-not-found', key)
    let resolved = 0
    let calls = 0
    const outcome = await replayPendingIngests(replayDeps({
      resolveSession: async () => { resolved += 1; return { events: pendingEvents } },
      call: async () => { calls += 1; return VALID_LLM_OUTPUT },
    }))
    expect(outcome).toEqual({ replayed: 0, kept: 0 })
    expect(resolved).toBe(0)
    expect(calls).toBe(0)
    expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(0)
  })

  it('重放命中 model_not_found：清 pending、写终态 skip、保留失败行，下个会话零调用且不阻塞队列（#84）', async () => {
    await markPendingIngest(store, 'sess-stale-model', 2)
    await markPendingIngest(store, 'sess-healthy', 2)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const staleCalls = { count: 0 }
      const healthyCalls = { count: 0 }
      const staleEvents = [
        turnStart(1),
        userMsg('旧会话第一轮', 2),
        { type: 'request/header', data: { header: { config: { provider: 'local', model: 'stale-renamed-model' } } }, time: Date.now(), seq: 3 },
        turnStart(2),
        userMsg('旧会话末轮输入', 200),
      ]
      const outcome1 = await replayPendingIngests(replayDeps({
        resolveSession: async (sessionId) => {
          if (sessionId === 'sess-stale-model') return { events: staleEvents }
          if (sessionId === 'sess-healthy') return { events: pendingEvents }
          return undefined
        },
        call: async (params) => {
          if (params.route.model === 'stale-renamed-model') {
            staleCalls.count += 1
            throw Object.assign(new Error('model stale-renamed-model not found'), { code: 'model_not_found' })
          }
          healthyCalls.count += 1
          return VALID_LLM_OUTPUT
        },
      }))
      // 失效路由出队（不计 kept 也不计 replayed），同批健康会话正常重放成功。
      expect(outcome1).toEqual({ replayed: 1, kept: 0 })
      expect(staleCalls.count).toBe(1)
      expect(healthyCalls.count).toBe(1)
      expect((await store.listAuditDetails(INGEST_PENDING_OP)).length).toBe(0)
      expect(await store.hasAudit(INGEST_SKIP_OP, encodeTurnKey('sess-stale-model', 2))).toBe(true)
      expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-healthy', 2))).toBe(true)
      // call-error 失败行仍落盘，保留失败可见性。
      const failed = (await store.listAuditDetails(INGEST_FAILED_OP)).map(detail => JSON.parse(detail) as Record<string, unknown>)
      expect(failed).toHaveLength(1)
      expect(failed[0]).toMatchObject({ turn: 2, reason: 'call-error', code: 'model_not_found' })

      // 下个会话再次重放：失效轮次不再发起任何 aux 调用。
      const outcome2 = await replayPendingIngests(replayDeps({
        resolveSession: async () => ({ events: staleEvents }),
        call: async () => { staleCalls.count += 1; return VALID_LLM_OUTPUT },
      }))
      expect(outcome2).toEqual({ replayed: 0, kept: 0 })
      expect(staleCalls.count).toBe(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('重放遇 pi-ai 包装的模型缺失：保留适配器错误码，下一次不再调用（#84）', async () => {
    await markPendingIngest(store, 'sess-old', 2)
    const failure = { code: 'PI_AI_ERROR', status: 404, message: '404: {"type":"model_not_found","code":404}' }
    const call = vi.fn(async () => { throw Object.assign(new Error(failure.message), { code: failure.code, failure }) })
    const deps = replayDeps({ resolveSession: async () => ({ events: pendingEvents }), call })
    await replayPendingIngests(deps)
    await replayPendingIngests(deps)
    expect(call).toHaveBeenCalledTimes(1)
    const key = encodeTurnKey('sess-old', 2)
    expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(false)
    expect(await store.hasAudit(INGEST_SKIP_OP, key)).toBe(true)
    const rows = await store.listAuditDetails(INGEST_FAILED_OP)
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0]!)).toMatchObject({ turn: 2, reason: 'call-error', code: 'PI_AI_ERROR' })
  })

  it.each(['RATE_LIMIT', 'TIMEOUT', 'NO_ADAPTER'])(
    '重放命中瞬态错误 %s：保留 pending 且不写 skip，下个会话重试成功（#84）',
    async (code) => {
      await markPendingIngest(store, 'sess-transient', 2)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        let calls = 0
        const first = await replayPendingIngests(replayDeps({
          resolveSession: async sessionId => (sessionId === 'sess-transient' ? { events: pendingEvents } : undefined),
          call: async () => {
            calls += 1
            throw Object.assign(new Error(`transient failure ${code}`), { code })
          },
        }))
        const key = encodeTurnKey('sess-transient', 2)
        expect(first).toEqual({ replayed: 0, kept: 1 })
        expect(calls).toBe(1)
        expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(true)
        expect(await store.hasAudit(INGEST_SKIP_OP, key)).toBe(false)

        // 下个会话恢复后重试成功，done 落键且 pending 出队。
        const second = await replayPendingIngests(replayDeps({
          resolveSession: async sessionId => (sessionId === 'sess-transient' ? { events: pendingEvents } : undefined),
          call: async () => {
            calls += 1
            return VALID_LLM_OUTPUT
          },
        }))
        expect(second).toEqual({ replayed: 1, kept: 0 })
        expect(calls).toBe(2)
        expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(false)
        expect(await store.hasAudit(INGEST_DONE_OP, key)).toBe(true)
      } finally {
        warn.mockRestore()
      }
    },
  )

  it('重放期间原连接因 drain 关闭后重开：model_not_found 仍通过新连接落 skip 并清 pending（#70/#84）', async () => {
    const dbPath = join(dir, 'reopen-84.db')
    let liveStore = await openEngramStore(dbPath)
    const openLive = async (): Promise<EngramStore> => liveStore
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await markPendingIngest(liveStore, 'sess-reopen', 2)
      let calls = 0
      const outcome = await replayPendingIngests(replayDeps({
        openStore: openLive,
        resolveStore: openLive,
        resolveSession: async sessionId => (sessionId === 'sess-reopen' ? { events: pendingEvents } : undefined),
        call: async () => {
          calls += 1
          // 模拟 drain 超时先关旧连接，再重开新连接。
          await liveStore.close()
          liveStore = await openEngramStore(dbPath)
          throw Object.assign(new Error('model gone after reopen'), { code: 'model_not_found' })
        },
      }))
      const key = encodeTurnKey('sess-reopen', 2)
      expect(outcome).toEqual({ replayed: 0, kept: 0 })
      expect(calls).toBe(1)
      expect(await liveStore.hasAudit(INGEST_PENDING_OP, key)).toBe(false)
      expect(await liveStore.hasAudit(INGEST_SKIP_OP, key)).toBe(true)
      const failed = (await liveStore.listAuditDetails(INGEST_FAILED_OP)).map(detail => JSON.parse(detail) as Record<string, unknown>)
      expect(failed).toHaveLength(1)
      expect(failed[0]).toMatchObject({ turn: 2, reason: 'call-error', code: 'model_not_found' })
    } finally {
      warn.mockRestore()
      await liveStore.close()
    }
  })

  it('超 14 天陈旧 pending 命中 model_not_found：按终态跳过出队（不计 kept）且写 skip（#84）', async () => {
    await markPendingIngest(store, 'sess-stale-old', 2)
    const oldTime = Date.now() - 20 * 86_400_000
    const staleOldEvents = [
      { type: 'turn/start', data: { turn: 1 }, time: oldTime, seq: 100 },
      { type: 'user/message', data: { content: [{ type: 'text', text: '旧会话第一轮' }] }, time: oldTime, seq: 102 },
      { type: 'request/header', data: { header: { config: { provider: 'local', model: 'stale-old-model' } } }, time: oldTime, seq: 103 },
      { type: 'turn/start', data: { turn: 2 }, time: oldTime, seq: 200 },
      { type: 'user/message', data: { content: [{ type: 'text', text: '旧会话末轮输入' }] }, time: oldTime, seq: 201 },
    ]
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const outcome = await replayPendingIngests(replayDeps({
        resolveSession: async sessionId => (sessionId === 'sess-stale-old' ? { events: staleOldEvents } : undefined),
        call: async () => { throw Object.assign(new Error('model gone'), { code: 'model_not_found' }) },
      }))
      const key = encodeTurnKey('sess-stale-old', 2)
      expect(outcome).toEqual({ replayed: 0, kept: 0 })
      expect(await store.hasAudit(INGEST_PENDING_OP, key)).toBe(false)
      expect(await store.hasAudit(INGEST_SKIP_OP, key)).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('遗留子代理 pending 默认写审计 skip（target_id=subagent）并清 pending，零 LLM 调用且不阻塞同批主会话（#84）', async () => {
    await markPendingIngest(store, 'sess-sub-legacy', 2)
    await markPendingIngest(store, 'sess-main-healthy', 2)
    let calls = 0
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const outcome = await replayPendingIngests(replayDeps({
        resolveSession: async (sessionId) => {
          if (sessionId === 'sess-sub-legacy') return { events: pendingEvents, origin: 'subagent' }
          if (sessionId === 'sess-main-healthy') return { events: pendingEvents }
          return undefined
        },
        call: async () => {
          calls += 1
          return VALID_LLM_OUTPUT
        },
      }))
      const subKey = encodeTurnKey('sess-sub-legacy', 2)
      const mainKey = encodeTurnKey('sess-main-healthy', 2)
      expect(outcome).toEqual({ replayed: 1, kept: 0 })
      expect(calls).toBe(1)
      expect(await store.hasAudit(INGEST_PENDING_OP, subKey)).toBe(false)
      expect(await store.hasAudit(INGEST_SKIP_OP, subKey, { target: 'subagent' })).toBe(true)
      expect(await store.hasAudit(INGEST_DONE_OP, subKey)).toBe(false)
      expect(await store.hasAudit(INGEST_DONE_OP, mainKey)).toBe(true)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('includeSubagents=true 时重放子代理 pending，并忽略历史 subagent skip 但仍遵守 model-not-found skip（#84）', async () => {
    const subKey = encodeTurnKey('sess-sub-optin', 2)
    const missingModelKey = encodeTurnKey('sess-sub-gone', 2)
    await store.audit(INGEST_SKIP_OP, 'subagent', subKey)
    await store.audit(INGEST_PENDING_OP, 'sess-sub-optin', subKey)
    await store.audit(INGEST_SKIP_OP, 'model-not-found', missingModelKey)
    await store.audit(INGEST_PENDING_OP, 'sess-sub-gone', missingModelKey)
    const seenSessionIds: string[] = []
    const outcome = await replayPendingIngests(replayDeps({
      includeSubagents: true,
      resolveSession: async () => ({ events: pendingEvents, origin: 'subagent' }),
      call: async (params) => {
        seenSessionIds.push(params.sessionId)
        return VALID_LLM_OUTPUT
      },
    }))
    expect(outcome).toEqual({ replayed: 1, kept: 0 })
    expect(seenSessionIds).toEqual(['sess-sub-optin'])
    expect(await store.hasAudit(INGEST_PENDING_OP, subKey)).toBe(false)
    expect(await store.hasAudit(INGEST_DONE_OP, subKey)).toBe(true)
    expect(await store.hasAudit(INGEST_PENDING_OP, missingModelKey)).toBe(false)
    expect(await store.hasAudit(INGEST_DONE_OP, missingModelKey)).toBe(false)
  })

  it('遗留子代理 pending 审计落库失败时记告警并计入 kept（不静默假装出队，#84）', async () => {
    await markPendingIngest(store, 'sess-sub-fail', 2)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const failingAuditStore = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === 'audit') return async () => { throw new Error('disk full') }
          return Reflect.get(target, prop, receiver)
        },
      })
      const outcome = await replayPendingIngests(replayDeps({
        openStore: async () => failingAuditStore,
        resolveSession: async () => ({ events: pendingEvents, origin: 'subagent' }),
      }))
      expect(outcome).toEqual({ replayed: 0, kept: 1 })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(await store.hasAudit(INGEST_PENDING_OP, encodeTurnKey('sess-sub-fail', 2))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('重放遇 model_not_found 时使用同 provider 的 fallback 重试一次，遇瞬态错误则保留 pending（#84）', async () => {
    await markPendingIngest(store, 'sess-replay-fallback-ok', 2)
    await markPendingIngest(store, 'sess-replay-fallback-429', 2)
    const calls: { sessionId: string; route: LlmRoute }[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const outcome = await replayPendingIngests(replayDeps({
        fallbackRoute: { provider: 'deepseek', model: 'deepseek-v4' },
        resolveSession: async () => ({ events: pendingEvents }),
        call: async ({ route, sessionId }) => {
          calls.push({ sessionId, route })
          if (route.model === 'deepseek-v4-flash') throw Object.assign(new Error('stale'), { code: 'MODEL_NOT_FOUND' })
          if (sessionId === 'sess-replay-fallback-ok') return VALID_LLM_OUTPUT
          throw Object.assign(new Error('rate limited on fallback'), { code: 'RATE_LIMIT' })
        },
      }))
      const okKey = encodeTurnKey('sess-replay-fallback-ok', 2)
      const retryKey = encodeTurnKey('sess-replay-fallback-429', 2)
      // 每次重试仍归属原会话，不依赖两个 pending 键的出队顺序。
      expect(calls).toHaveLength(4)
      for (const id of ['sess-replay-fallback-ok', 'sess-replay-fallback-429']) {
        expect(calls.filter(call => call.sessionId === id).map(call => call.route)).toEqual([
          { provider: 'deepseek', model: 'deepseek-v4-flash' },
          { provider: 'deepseek', model: 'deepseek-v4' },
        ])
      }
      expect(outcome).toEqual({ replayed: 1, kept: 1 })
      expect(await store.hasAudit(INGEST_DONE_OP, okKey)).toBe(true)
      expect(await store.hasAudit(INGEST_PENDING_OP, okKey)).toBe(false)
      expect(await store.hasAudit(INGEST_PENDING_OP, retryKey)).toBe(true)
      expect(await store.hasAudit(INGEST_SKIP_OP, retryKey)).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('摄取写入四态', () => {
  /** 固定向量伪嵌入器：登记文本按表给向量，未登记文本给正交一热向量（维度 2 起，0/1 留给显式登记）。 */
  const fixedEmbedder = (table: Record<string, readonly number[]>) => {
    const dims = new Map<string, number>()
    let next = 2
    return {
      model: 'pseudo',
      embed: async (texts: readonly string[]) => texts.map(text => {
        const vector = new Float32Array(512)
        const pinned = table[text]
        if (pinned !== undefined) {
          pinned.forEach((value, index) => { vector[index] = value })
          return vector
        }
        let dim = dims.get(text)
        if (dim === undefined) { dim = next; next += 1; dims.set(text, dim) }
        vector[dim] = 1
        return vector
      }),
      close: async () => undefined,
    }
  }
  /** 构造 [1,0,...] 向量的辅助。 */
  const unitVec = (coords: readonly number[]): Float32Array => {
    const vector = new Float32Array(512)
    coords.forEach((value, index) => { vector[index] = value })
    return vector
  }

  it('复述候选 MERGE：并入强化既有条目，不新建、不计 written', async () => {
    const existing = await store.write({ scope: 'user', kind: 'preference', content: '既有偏好条目', embedding: unitVec([1, 0]) })
    const outcome = await ingestPreviousTurn(baseDeps({
      embedder: Promise.resolve(fixedEmbedder({ '用户最喜欢的编程语言是 TypeScript': [1, 0] })),
      call: async () => JSON.stringify([{ content: '用户最喜欢的编程语言是 TypeScript', kind: 'preference', importance: 0.8 }]),
    }))
    expect(outcome.merged).toBe(1)
    expect(outcome.written).toBe(0)
    expect((await store.stats()).total).toBe(1)
    const reinforced = await store.get(existing.id)
    expect(reinforced?.confidence).toBeCloseTo(0.55, 5)
    expect(reinforced?.accessCount).toBe(1)
    const ops = await store.recentOps(10)
    expect(ops.some(op => op.op === 'write-merge' && op.targetId === existing.id)).toBe(true)
  })

  it('defer 带候选落库并建 contradicts 边（计入 written 与 deferred）', async () => {
    const existing = await store.write({ scope: 'user', kind: 'fact', content: '项目包管理器是 pnpm 9', embedding: unitVec([1, 0]) })
    const outcome = await ingestPreviousTurn(baseDeps({
      embedder: Promise.resolve(fixedEmbedder({ '项目包管理器升级到 pnpm 10': [0.9, Math.sqrt(0.19)] })),
      call: async () => JSON.stringify([{ content: '项目包管理器升级到 pnpm 10', kind: 'fact' }]),
    }))
    expect(outcome.written).toBe(1)
    expect(outcome.deferred).toBe(1)
    const edges = (await store.exportAll()).edges
    expect(edges.some(edge => edge.type === 'contradicts' && edge.to === existing.id)).toBe(true)
  })

  it('同批重复候选 DROP 计入 dropped；嵌入不可用时全部 ACCEPT', async () => {
    const dup = await ingestPreviousTurn(baseDeps({
      call: async () => JSON.stringify([
        { content: '重复的事实条目', kind: 'fact' },
        { content: '重复的事实条目', kind: 'fact' },
      ]),
    }))
    expect(dup.written).toBe(1)
    expect(dup.dropped).toBe(1)
    expect(dup.merged).toBe(0)
  })

  it('F13 逐条隔离：单条嵌入抛错不弃掉后续候选', async () => {
    const flaky = {
      model: 'flaky-test',
      embed: async (texts: readonly string[]) => {
        if (texts[0] === '这条候选的嵌入会失败') throw new Error('embed endpoint hiccup')
        return [unitVec([0.5, Math.sqrt(0.75)])]
      },
      close: async () => undefined,
    }
    const outcome = await ingestPreviousTurn(baseDeps({
      embedder: Promise.resolve(flaky),
      call: async () => JSON.stringify([
        { content: '这条候选的嵌入会失败', kind: 'fact' },
        { content: '这条候选正常落库', kind: 'fact' },
      ]),
    }))
    // 失败的那条计入 dropped，后续候选照常写入，回合整体仍是成功（done 键照写）。
    expect(outcome.dropped).toBe(1)
    expect(outcome.written).toBe(1)
    expect(outcome.skipped).toBeNull()
    const ops = await store.recentOps(10)
    expect(ops.some(op => op.op === 'ingest-done')).toBe(true)
  })

  it('F13 对偶面：全败回合不写 done 键，报告 all-candidates-failed 以保留 pending', async () => {
    const broken = {
      model: 'broken-test',
      embed: async (): Promise<Float32Array[]> => { throw new Error('embedder down for the whole turn') },
      close: async () => undefined,
    }
    const outcome = await ingestPreviousTurn(baseDeps({
      embedder: Promise.resolve(broken),
      call: async () => JSON.stringify([
        { content: '全败回合的候选甲', kind: 'fact' },
        { content: '全败回合的候选乙', kind: 'fact' },
      ]),
    }))
    expect(outcome.skipped).toBe('all-candidates-failed')
    expect(outcome.written).toBe(0)
    expect(outcome.dropped).toBe(2)
    // done 键不存在（重放侧据此保留 pending）；库里零写入。
    const ops = await store.recentOps(20)
    expect(ops.some(op => op.op === 'ingest-done')).toBe(false)
    expect((await store.stats()).total).toBe(0)
  })

  it('merge 路径带实体：实体挂到被强化的既有条目，不新建记忆', async () => {
    const existing = await store.write({ scope: 'user', kind: 'preference', content: '既有偏好条目', embedding: unitVec([1, 0]) })
    const outcome = await ingestPreviousTurn(baseDeps({
      embedder: Promise.resolve(fixedEmbedder({ '用户最喜欢的编程语言是 TypeScript': [1, 0] })),
      call: async () => JSON.stringify([
        { content: '用户最喜欢的编程语言是 TypeScript', kind: 'preference', importance: 0.8,
          entities: [{ name: 'TypeScript', kind: 'tool' }] },
      ]),
    }))
    expect(outcome.merged).toBe(1)
    expect((await store.stats()).total).toBe(1)
    const linked = (await store.entitiesOfNodes([existing.id])).get(existing.id) ?? []
    expect(linked.map(entity => entity.name)).toEqual(['TypeScript'])
  })
})

describe('parseEntityMentions（模型输出边界校验）', () => {
  it('合法提及保留：name 去空白、aliases 过滤非字符串与空值', () => {
    expect(parseEntityMentions([
      { name: '  DeepSeek Harness  ', kind: 'project', aliases: ['DSH', '', 42, '   '] },
      { name: 'ken', kind: 'person' },
    ])).toEqual([
      { name: 'DeepSeek Harness', kind: 'project', aliases: ['DSH'] },
      { name: 'ken', kind: 'person' },
    ])
  })

  it('非法条目一律丢弃：非数组、非对象、缺 name、空名、超长名；kind 非法回退 other', () => {
    expect(parseEntityMentions('不是数组')).toEqual([])
    expect(parseEntityMentions([null, 42, '字符串', { noName: true }])).toEqual([])
    expect(parseEntityMentions([{ name: 42 }, { name: '   ' }, { name: 'x'.repeat(81) }])).toEqual([])
    expect(parseEntityMentions([{ name: '某物', kind: 'creature' }])).toEqual([{ name: '某物', kind: 'other' }])
  })
})

describe('摄取管线实体关联（schema v10）', () => {
  it('accept 路径：候选 entities 消解落词典并挂到新记忆', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => JSON.stringify([
        { content: '用户在开发 dsh-engram 记忆插件', kind: 'fact', importance: 0.7,
          entities: [{ name: 'ken', kind: 'person', aliases: ['阿肯'] }, { name: 'dsh-engram', kind: 'project' }] },
      ]),
    }))
    expect(outcome.written).toBe(1)
    // 两个实体落词典。
    expect((await store.listEntities({ limit: 10, offset: 0 })).total).toBe(2)
    // 关联反查命中两条。
    const record = (await store.topActive('user', 10))[0]!
    const linked = (await store.entitiesOfNodes([record.id])).get(record.id) ?? []
    expect(linked.map(entity => entity.name).sort()).toEqual(['dsh-engram', 'ken'])
  })

  it('候选无 entities 字段时不写词典', async () => {
    await ingestPreviousTurn(baseDeps())
    expect((await store.listEntities({ limit: 10, offset: 0 })).total).toBe(0)
    expect((await store.topActive('user', 10)).length).toBe(2)
  })

  it('实体消解失败静默：记忆照常落库，不阻塞摄取', async () => {
    // 词典层故障（如磁盘损坏）：消解抛错被吞掉，候选处置不受影响。
    const failing: EngramStore = {
      ...store,
      resolveEntities: async () => { throw new Error('实体词典故障') },
    }
    const outcome = await ingestPreviousTurn(baseDeps({
      openStore: async () => failing,
      call: async () => JSON.stringify([
        { content: '词典故障也照常落库的记忆', kind: 'fact',
          entities: [{ name: 'ken', kind: 'person' }] },
      ]),
    }))
    expect(outcome.written).toBe(1)
    expect((await store.topActive('user', 10)).some(record => record.content === '词典故障也照常落库的记忆')).toBe(true)
    expect((await store.listEntities({ limit: 10, offset: 0 })).total).toBe(0)
  })
})

describe('parseFactMentions（模型输出边界校验）', () => {
  it('合法提及保留：entity 与 content 去空白', () => {
    expect(parseFactMentions([
      { entity: '  ken  ', content: '  ken 用 vim 编辑  ' },
      { entity: 'dsh-engram', content: '存储引擎是 SQLite' },
    ])).toEqual([
      { entity: 'ken', content: 'ken 用 vim 编辑' },
      { entity: 'dsh-engram', content: '存储引擎是 SQLite' },
    ])
  })

  it('非法条目一律丢弃：非数组、非对象、缺 entity/content、空值、超长', () => {
    expect(parseFactMentions('不是数组')).toEqual([])
    expect(parseFactMentions([null, 42, '字符串', { entity: 'ken' }, { content: 'x' }])).toEqual([])
    expect(parseFactMentions([
      { entity: '   ', content: '事实内容' },
      { entity: 'ken', content: '   ' },
      { entity: 'x'.repeat(81), content: '事实内容' },
      { entity: 'ken', content: 'x'.repeat(501) },
    ])).toEqual([])
  })
})

describe('摄取管线事实抽取（schema v11）', () => {
  it('accept 路径：候选 facts 按归一化实体名对上后写入事实表并带来源记忆', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => JSON.stringify([
        { content: '用户把 dsh-engram 的存储迁到了 SQLite', kind: 'fact', importance: 0.7,
          entities: [{ name: 'dsh-engram', kind: 'project' }],
          facts: [{ entity: 'dsh-engram', content: 'dsh-engram 的存储引擎是 SQLite' }] },
      ]),
    }))
    expect(outcome.written).toBe(1)
    const [entity] = (await store.listEntities({ q: 'dsh-engram', limit: 10, offset: 0 })).items
    const { items: facts } = await store.factsOfEntity({ entityId: entity!.entity.id, limit: 10, offset: 0 })
    expect(facts.map(fact => fact.content)).toEqual(['dsh-engram 的存储引擎是 SQLite'])
    // 来源记忆回指抽出该事实的候选条目。
    const record = (await store.topActive('user', 10))[0]!
    expect(facts[0]?.sourceNodeId).toBe(record.id)
  })

  it('facts.entity 对不上同批实体时整条丢弃', async () => {
    await ingestPreviousTurn(baseDeps({
      call: async () => JSON.stringify([
        { content: '候选带一条孤儿事实', kind: 'fact',
          entities: [{ name: 'ken', kind: 'person' }],
          facts: [
            { entity: 'ghost', content: '幽灵事实：没有对应实体' },
            { entity: 'ken', content: 'ken 的事实：正常落表' },
          ] },
      ]),
    }))
    // 孤儿事实不落表，幽灵实体也不进词典。
    expect((await store.listEntities({ limit: 10, offset: 0 })).total).toBe(1)
    const [entity] = (await store.listEntities({ q: 'ken', limit: 10, offset: 0 })).items
    const { items: facts } = await store.factsOfEntity({ entityId: entity!.entity.id, limit: 10, offset: 0 })
    expect(facts.map(fact => fact.content)).toEqual(['ken 的事实：正常落表'])
  })

  it('事实写入失败静默：记忆照常落库，不阻塞摄取', async () => {
    // 事实表故障（如磁盘损坏）：与实体消解同纪律，只跳过增强数据。
    const failing: EngramStore = {
      ...store,
      writeFacts: async () => { throw new Error('事实表故障') },
    }
    const outcome = await ingestPreviousTurn(baseDeps({
      openStore: async () => failing,
      call: async () => JSON.stringify([
        { content: '事实表故障也照常落库的记忆', kind: 'fact',
          entities: [{ name: 'ken', kind: 'person' }],
          facts: [{ entity: 'ken', content: '这条事实写不进去' }] },
      ]),
    }))
    expect(outcome.written).toBe(1)
    expect((await store.topActive('user', 10)).some(record => record.content === '事实表故障也照常落库的记忆')).toBe(true)
    // 实体已落词典、关联已建，只有事实写入被吞。
    const [entity] = (await store.listEntities({ q: 'ken', limit: 10, offset: 0 })).items
    const { total } = await store.factsOfEntity({ entityId: entity!.entity.id, limit: 10, offset: 0 })
    expect(total).toBe(0)
  })
})

describe('userTexts: чей голос считается репликой человека', () => {
  const message = (kind: string, text: string, seq: number) => ({
    seq,
    type: 'user/message',
    time: 0,
    data: { source: { kind }, content: [{ type: 'text', text }] },
  })

  it('берёт только набранное человеком, служебные снимки отбрасывает', () => {
    // Живая проверка 21.10: английские служебные события (снимок рантайма, каталог
    // навыков, инструкции агента) перевешивали русскую речь — дворец получал «en».
    const events = [
      message('user', 'перезапустил', 1),
      message('runtime-context', 'Current runtime context. This snapshot supersedes', 2),
      message('skill-catalog', '<system-reminder> A skill is a reusable set', 3),
      message('agent-instructions', '<system-reminder> The following workspace instructions', 4),
      message('user', 'ладно делаем дальше работу', 5),
    ]
    expect(userTexts(events as never)).toEqual(['перезапустил', 'ладно делаем дальше работу'])
  })

  it('незнакомый вид события тоже не считается голосом человека', () => {
    // Ошибиться в сторону «спросить» безопаснее, чем назначить дворцу чужой язык.
    expect(userTexts([message('some-new-harness-note', 'Some English note', 1)] as never)).toEqual([])
  })
})

describe('salvageJsonArrayPrefix（issue #75 截断输出抢救）', () => {
  it('完整数组原样解析', () => {
    expect(salvageJsonArrayPrefix('[{"a":1},{"b":2}]')).toEqual([{ a: 1 }, { b: 2 }])
  })

  it('截断的第二个元素：完整前缀获救', () => {
    expect(salvageJsonArrayPrefix('[{"content":"完整的一条","kind":"fact"},{"content":"半截')).toEqual([
      { content: '完整的一条', kind: 'fact' },
    ])
  })

  it('嵌套对象/数组与含括号、转义引号的字符串', () => {
    expect(salvageJsonArrayPrefix('[{"a":[1,{"b":"]\\"x"}],"c":"[,{\\"d\\":1}"}]')).toEqual([
      { a: [1, { b: ']"x' }], c: '[,{"d":1}' },
    ])
  })

  it('尾逗号：忽略悬挂逗号', () => {
    expect(salvageJsonArrayPrefix('[1,2,]')).toEqual([1, 2])
  })

  it('数组元素与字面量', () => {
    expect(salvageJsonArrayPrefix('[[1,2],[3')).toEqual([[1, 2]])
    expect(salvageJsonArrayPrefix('[true,null,3,4]')).toEqual([true, null, 3, 4])
  })

  it('散落括号的散文：一个都解析不了 => undefined', () => {
    expect(salvageJsonArrayPrefix('前言 [oops { stray ] bracket')).toBeUndefined()
    expect(salvageJsonArrayPrefix('没有数组结构')).toBeUndefined()
    expect(salvageJsonArrayPrefix('')).toBeUndefined()
  })

  it('代码栅栏内截断 JSON：同样抢救', () => {
    expect(salvageJsonArrayPrefix('```json\n[{"k":"v"},\n```')).toEqual([{ k: 'v' }])
  })

  it('parseIngestCandidates：整段优先，失败走抢救', () => {
    expect(parseIngestCandidates(VALID_LLM_OUTPUT)).toHaveLength(2)
    expect(parseIngestCandidates('x [ {"a":1} y')).toEqual([{ a: 1 }])
    expect(parseIngestCandidates('完全无结构')).toBeUndefined()
    expect(parseIngestCandidates('[]')).toEqual([])
  })
})

describe('摄取失败可见性（issue #75 失败行）', () => {
  /** 读取 ingest-failed 行的 detail JSON。 */
  const failedRows = async (): Promise<Record<string, unknown>[]> =>
    (await store.listAuditDetails(INGEST_FAILED_OP)).map(detail => JSON.parse(detail) as Record<string, unknown>)

  it('call 抛 LLM_EMPTY_OUTPUT 两次：按空答案处理，恰好两次调用，一条 empty-answer 失败行', async () => {
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => {
        calls += 1
        throw new EngramError('LLM_EMPTY_OUTPUT', '辅助调用返回空输出')
      },
    }))
    expect(outcome.skipped).toBe('empty-answer')
    expect(calls).toBe(2)
    const rows = await failedRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ turn: 1, reason: 'empty-answer' })
  })

  it('适配器对「零内容块却正常结束」抛的 EMPTY_RESPONSE 同样按空答案处理', async () => {
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => {
        calls += 1
        // 宿主 LlmError 的形状：Error 子类 + 字符串 code（不是 EngramError）。
        throw Object.assign(new Error('DeepSeek Messages returned no content'), { code: 'EMPTY_RESPONSE' })
      },
    }))
    expect(outcome.skipped).toBe('empty-answer')
    expect(calls).toBe(2)
    expect(await failedRows()).toHaveLength(1)
  })

  it('call 先抛空输出、再给有效 JSON：成功且零失败行（死代码复活回归）', async () => {
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => {
        calls += 1
        if (calls === 1) throw new EngramError('LLM_EMPTY_OUTPUT', '辅助调用返回空输出')
        return VALID_LLM_OUTPUT
      },
    }))
    expect(outcome.skipped).toBeNull()
    expect(outcome.written).toBe(2)
    expect(calls).toBe(2)
    expect(await failedRows()).toHaveLength(0)
  })

  it('截断的数组输出：抢救出完整前缀候选，照常写 done 键、零失败行', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async () => '[{"content":"完整的一条","kind":"fact"},{"content":"半截',
    }))
    expect(outcome.skipped).toBeNull()
    expect(outcome.candidates).toBe(1)
    expect(outcome.written).toBe(1)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(true)
    expect(await failedRows()).toHaveLength(0)
    expect((await store.topActive('user', 10)).some(record => record.content === '完整的一条')).toBe(true)
  })

  it('不可解析输出：unparseable-output 失败行携带输出片段与调用收尾信息', async () => {
    const outcome = await ingestPreviousTurn(baseDeps({
      call: async (params) => {
        params.onCallInfo?.({ finish: 'stop', outputTokens: 123, reasoningTokens: 45 })
        return '模型开始自由发挥，完全没有 JSON。'
      },
    }))
    expect(outcome.skipped).toBe('unparseable-output')
    const rows = await failedRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      turn: 1,
      reason: 'unparseable-output',
      finish: 'stop',
      outputTokens: 123,
      reasoningTokens: 45,
    })
    expect(String(rows[0]!.output)).toContain('自由发挥')
  })

  it('call 抛普通错误：call-error 失败行且错误原样上抛', async () => {
    const result = await ingestPreviousTurn(baseDeps({
      call: async () => { throw new Error('provider exploded (ECONNRESET)') },
    })).then(value => value, (error: unknown) => error)
    expect(result).toBeInstanceOf(Error)
    expect((result as Error).message).toContain('ECONNRESET')
    const rows = await failedRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ turn: 1, reason: 'call-error', error: 'provider exploded (ECONNRESET)' })
  })

  it('全败回合：all-candidates-failed 失败行带候选数', async () => {
    const broken = {
      model: 'broken-test',
      embed: async (): Promise<Float32Array[]> => { throw new Error('embedder down for the whole turn') },
      close: async () => undefined,
    }
    const outcome = await ingestPreviousTurn(baseDeps({
      embedder: Promise.resolve(broken),
      call: async () => JSON.stringify([{ content: '全败回合的候选甲', kind: 'fact' }]),
    }))
    expect(outcome.skipped).toBe('all-candidates-failed')
    const rows = await failedRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ turn: 1, reason: 'all-candidates-failed', candidates: 1 })
  })

  it('切到最小块仍超限：max-tokens-floor 失败行记放弃块数，轮次照常 done', async () => {
    // 100 字符文本：首切两半各 ~50 字符 < EXTRACT_MIN_CHUNK(80)，两块都放弃。
    const maxTokensError = (): Error => {
      const error = new Error('输出超预算')
      ;(error as Error & { code?: string }).code = 'LLM_MAX_TOKENS'
      return error
    }
    let calls = 0
    const outcome = await ingestPreviousTurn(baseDeps({
      events: [
        turnStart(1),
        userMsg(`长文本。${'内容'.repeat(74)}`, 3),
        toolCall('c1', 'fs_read', 4),
        toolResult('c1', 5),
        toolCall('c2', 'web_search', 6),
        toolResult('c2', 7),
        assistantMsg('助手的完整回答', 8),
        routeHeader(9),
        turnStart(2),
        userMsg('现在的问题', 200),
      ],
      call: async () => {
        calls += 1
        throw maxTokensError()
      },
    }))
    expect(outcome.skipped).toBeNull()
    expect(outcome.candidates).toBe(0)
    expect(calls).toBe(3)
    expect(await store.hasAudit(INGEST_DONE_OP, encodeTurnKey('sess-ingest-1', 1))).toBe(true)
    const rows = await failedRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ turn: 1, reason: 'max-tokens-floor', abandoned: 2 })
  })

  it('成功与确定性跳过不落失败行', async () => {
    await ingestPreviousTurn(baseDeps())
    expect(await failedRows()).toHaveLength(0)
    // 低活动轮（节流确定性跳过）：同样零失败行。
    await ingestPreviousTurn(baseDeps({
      events: [turnStart(1), userMsg('好的', 2), turnStart(2), userMsg('现在的问题', 200)],
    }))
    expect(await failedRows()).toHaveLength(0)
  })

  it('signal 已中止：不落失败行（错误照旧上抛）', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await ingestPreviousTurn(baseDeps({
      signal: controller.signal,
      call: async () => { throw new Error('late error after abort') },
    })).then(value => value, (error: unknown) => error)
    expect(result).toBeInstanceOf(Error)
    expect(await failedRows()).toHaveLength(0)
  })
})
