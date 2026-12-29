/**
 * 整理统一入口（#99）：定时器、路由、工具共用的一把锁 + 无变更跳过 + 衰减判准同源。
 *
 * 此前手动路由没有互斥、不看变更、也不传用户的衰减配置，和定时器是两套行为。
 * 这里用真实 SQLite 库钉死三件事：锁真的拦得住并发且一定会放掉；force / 种子
 * 各自的语义；传进来的衰减判准原样到达 store.decay。
 * @module tests/consolidation-runner
 */

import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consolidationInProgress, consolidateOnce } from '../src/consolidation/runner.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'
import type { EngramScope } from '../src/types.ts'

let dir: string
let store: EngramStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-runner-'))
  store = await openEngramStore(join(dir, 'user.db'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await store.close()
  expect(consolidationInProgress()).toBeUndefined()
})

/** 没有嵌入器、不带衰减判准的最小依赖：三个库都开同一个测试库。 */
const plainDeps = {
  openStore: async (_scope: EngramScope): Promise<EngramStore> => store,
  embedder: Promise.resolve(undefined),
  decayAfterDays: undefined,
  decayImportanceBelow: undefined,
}

describe('无变更就跳过，force 与种子例外', () => {
  it('从没整理过 → 照跑，并写一条 consolidation 审计行', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '一条记忆', importance: 0.5, confidence: 0.5 })
    const outcome = await consolidateOnce(plainDeps)
    expect(outcome.ran).toBe(true)
    if (!outcome.ran) return
    expect(outcome.scope).toBe('user')
    expect(outcome.report.tookMs).toBeGreaterThanOrEqual(0)
    expect(await store.latestAuditSeq('consolidation')).toBeDefined()
  })

  it('整理后没有新写入 → 不 force 就跳过，force 照跑', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '一条记忆', importance: 0.5, confidence: 0.5 })
    await consolidateOnce(plainDeps)
    const skipped = await consolidateOnce(plainDeps)
    expect(skipped).toEqual({ ran: false, scope: 'user', reason: 'no-change' })
    const forced = await consolidateOnce(plainDeps, { force: true })
    expect(forced.ran).toBe(true)
  })

  it('整理后有新写入 → 不 force 也跑', async () => {
    await consolidateOnce(plainDeps)
    await store.write({ scope: 'user', kind: 'fact', content: '后来又记了一条', importance: 0.5, confidence: 0.5 })
    const outcome = await consolidateOnce(plainDeps)
    expect(outcome.ran).toBe(true)
  })

  it('带种子的合并在无变更时也跑；空种子视同没传', async () => {
    const { id } = await store.write({ scope: 'user', kind: 'fact', content: '种子条目', importance: 0.5, confidence: 0.5 })
    await consolidateOnce(plainDeps)
    expect((await consolidateOnce(plainDeps, { candidates: [id] })).ran).toBe(true)
    expect((await consolidateOnce(plainDeps, { candidates: [] })).ran).toBe(false)
  })

  it('scope 缺省 user，显式 shared 回 shared', async () => {
    const outcome = await consolidateOnce(plainDeps, { scope: 'shared' })
    expect(outcome.scope).toBe('shared')
  })
})

describe('衰减判准同源', () => {
  it('传进来的 decayAfterDays / decayImportanceBelow 原样到达 store.decay', async () => {
    const decay = vi.spyOn(store, 'decay')
    await consolidateOnce({ ...plainDeps, decayAfterDays: 7, decayImportanceBelow: 0.4 }, { force: true })
    expect(decay).toHaveBeenCalledWith({ importanceBelow: 0.4, olderThanDays: 7 })
  })

  it('不传就是 runConsolidation 的内置缺省（30 天 / 0.3）', async () => {
    const decay = vi.spyOn(store, 'decay')
    await consolidateOnce(plainDeps, { force: true })
    expect(decay).toHaveBeenCalledWith({ importanceBelow: 0.3, olderThanDays: 30 })
  })
})

describe('进程内互斥', () => {
  it('一轮进行中再触发 → 回 busy 并说明是谁在跑；跑完后下一轮照常', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slowDeps = {
      ...plainDeps,
      openStore: async (): Promise<EngramStore> => { await gate; return store },
    }
    const first = consolidateOnce(slowDeps, { scope: 'shared', force: true })
    try {
      expect(consolidationInProgress()?.scope).toBe('shared')
      const second = await consolidateOnce(plainDeps, { force: true })
      expect(second).toEqual({ ran: false, scope: 'user', reason: 'busy', busyScope: 'shared', busyForMs: expect.any(Number) })
    } finally {
      release()
    }
    expect((await first).ran).toBe(true)
    expect(consolidationInProgress()).toBeUndefined()
    expect((await consolidateOnce(plainDeps, { force: true })).ran).toBe(true)
  })

  it('开库失败也会放锁：错误原样抛出，下一轮不被卡住', async () => {
    const broken = { ...plainDeps, openStore: async (): Promise<EngramStore> => { throw new Error('database is locked') } }
    await expect(consolidateOnce(broken, { force: true })).rejects.toThrow('database is locked')
    expect(consolidationInProgress()).toBeUndefined()
    expect((await consolidateOnce(plainDeps, { force: true })).ran).toBe(true)
  })
})
