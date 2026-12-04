import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { INGEST_DONE_OP, encodeTurnKey, ingestFinalTurn } from '../src/ingest/hook.ts'
import { createInFlightTracker } from '../src/ingest/inflight.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'

/**
 * 在飞摄取登记簿与「卸载前先等收尾」的回归测试（issue #70）。
 *
 * 现场：末轮摄取是 fire-and-forget，headless 会话秒退时插件清理器先 `closeStores()`，
 * 摄取里的辅助 LLM 调用回来后写 done 键 → `statement has been finalized`
 * （ERR_INVALID_STATE）。done 永远写不进去，pending 永远排不掉。
 */

function deferred<T>(): { promise: Promise<T>, resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

describe('createInFlightTracker', () => {
  it('空登记簿 drain 立即返回', async () => {
    const tracker = createInFlightTracker()
    expect(tracker.size).toBe(0)
    await expect(tracker.drain(50)).resolves.toBeUndefined()
  })

  it('drain 等在飞作业收尾，作业出册', async () => {
    const tracker = createInFlightTracker()
    const gate = deferred<void>()
    let settled = false
    const job = tracker.track(gate.promise.then(() => { settled = true }))
    expect(tracker.size).toBe(1)
    const draining = tracker.drain(1000)
    await Promise.resolve()
    expect(settled).toBe(false)
    gate.resolve()
    await job
    await draining
    expect(settled).toBe(true)
    expect(tracker.size).toBe(0)
  })

  it('超时返回并报告未收尾作业数（不把卸载拖死）', async () => {
    const tracker = createInFlightTracker()
    const gate = deferred<void>()
    const job = tracker.track(gate.promise)
    let remaining = -1
    await tracker.drain(20, (count) => { remaining = count })
    expect(remaining).toBe(1)
    gate.resolve()
    await job
  })

  it('drain 期间新登记的作业同样被等', async () => {
    const tracker = createInFlightTracker()
    const first = deferred<void>()
    const second = deferred<void>()
    let secondSettled = false
    let drainedBeforeSecond = false
    const jobA = tracker.track(first.promise)
    const draining = tracker.drain(1000).then(() => { drainedBeforeSecond = !secondSettled })
    const jobB = tracker.track(second.promise.then(() => { secondSettled = true }))
    first.resolve()
    await jobA
    expect(tracker.size).toBe(1)
    second.resolve()
    await jobB
    await draining
    expect(secondSettled).toBe(true)
    expect(drainedBeforeSecond).toBe(false)
  })

  it('作业失败不产生未处理 rejection，drain 照常返回', async () => {
    const tracker = createInFlightTracker()
    const failing = tracker.track(Promise.reject(new Error('boom')))
    await expect(failing).rejects.toThrow('boom')
    await expect(tracker.drain(50)).resolves.toBeUndefined()
    expect(tracker.size).toBe(0)
  })
})

/** 末轮事件：一轮 turn/start + 一条用户消息 + 路由头（slice='last' 不走节流）。 */
const finalTurnEvents = () => [
  { type: 'turn/start', data: { turn: 1 }, time: Date.now(), seq: 100 },
  { type: 'user/message', data: { content: [{ type: 'text', text: '我的工位号是 A-17。' }] }, time: Date.now(), seq: 3 },
  { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4-flash' } } }, time: Date.now(), seq: 9 },
]

const LLM_OUTPUT = JSON.stringify([{ content: '用户的工位号是 A-17', kind: 'fact', importance: 0.7 }])

const SESSION_ID = 'sess-inflight-1'
const DONE_KEY = encodeTurnKey(SESSION_ID, 1)

/** 装配一次末轮摄取：LLM 调用卡在闸门上，直到测试放行。 */
function finalTurnDeps(store: EngramStore, entered: () => void, release: Promise<void>) {
  return {
    events: finalTurnEvents(),
    sessionId: SESSION_ID,
    turn: 0,
    slice: 'last' as const,
    openStore: async () => store,
    openAuditStore: async () => store,
    embedder: Promise.resolve(undefined),
    mode: 'light' as const,
    routeOverride: undefined,
    call: async () => {
      entered()
      await release
      return LLM_OUTPUT
    },
    logRequest: () => undefined,
    signal: new AbortController().signal,
  }
}

async function withStore<T>(run: (store: EngramStore, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'engram-inflight-'))
  const store = await openEngramStore(join(dir, 'user.db'))
  try {
    return await run(store, dir)
  } finally {
    // 控制组里库已被测试主动关掉，二次 close 失败无妨。
    try { await store.close() } catch { /* 已关 */ }
  }
}

describe('卸载前等待在飞摄取（#70 现场）', () => {
  it('先 drain 再关库：末轮摄取的 done 键落库', async () => {
    await withStore(async (store) => {
      const entered = deferred<void>()
      const gate = deferred<void>()
      const tracker = createInFlightTracker()
      const job = tracker.track(ingestFinalTurn(finalTurnDeps(store, () => entered.resolve(), gate.promise)))
      const draining = tracker.drain(5000)
      await entered.promise
      gate.resolve()
      const outcome = await job
      await draining
      expect(outcome?.skipped).toBeNull()
      expect(await store.hasAudit(INGEST_DONE_OP, DONE_KEY)).toBe(true)
    })
  })

  it('不等就关库（0.13.17 的现场）：done 键写不进去，末轮记忆丢失', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await withStore(async (store, dir) => {
        const entered = deferred<void>()
        const gate = deferred<void>()
        const job = ingestFinalTurn(finalTurnDeps(store, () => entered.resolve(), gate.promise))
        await entered.promise
        // 卸载先跑 closeStores()：预编译语句全部 finalize。
        await store.close()
        gate.resolve()
        const outcome = await job
        expect(outcome?.skipped).toBe('all-candidates-failed')
        // 现场里 pending 反而写得进去：persistPending 重新 openAuditStore()，
        // 而 closeStores 已清空缓存，等于重开一条新连接——本用例的 deps 复用已关句柄，
        // 所以这里连 pending 也没有，两条路都堵死。
        const reopened = await openEngramStore(join(dir, 'user.db'))
        try {
          expect(await reopened.hasAudit(INGEST_DONE_OP, DONE_KEY)).toBe(false)
        } finally {
          await reopened.close()
        }
      })
    } finally {
      warn.mockRestore()
    }
  })
})
