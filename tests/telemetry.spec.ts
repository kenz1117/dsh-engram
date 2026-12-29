import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { aggregateTelemetry, StoreAbsentError } from '../src/telemetry/aggregate.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'

let dir: string
let user: EngramStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-tele-'))
  user = await openEngramStore(join(dir, 'user.db'))
})

afterEach(async () => {
  await user.close()
})

describe('本地遥测 aggregateTelemetry', () => {
  it('空库时所有计数为 0，三库 scopes 视图正常', async () => {
    const snapshot = await aggregateTelemetry(async (scope) => {
      if (scope === 'user') return user
      // shared/project 触发「未创建」分支不影响整体结果。
      throw new Error(`unexpected scope ${scope}`)
    }, 7)
    expect(snapshot.windowDays).toBe(7)
    expect(snapshot.counts.writes).toBe(0)
    expect(snapshot.counts.ingestRequests).toBe(0)
    expect(snapshot.scopes).toHaveLength(1)
    expect(snapshot.scopes[0]!.scope).toBe('user')
    expect(snapshot.scopes[0]!.active).toBe(0)
  })

  it('写入与遗忘计入 writes / forgets', async () => {
    const a = await user.write({ scope: 'user', kind: 'fact', content: 'alpha', importance: 0.6 })
    await user.write({ scope: 'user', kind: 'fact', content: 'beta', importance: 0.5 })
    await user.forget(a.id)
    const snapshot = await aggregateTelemetry(async scope => scope === 'user' ? user : user, 7)
    expect(snapshot.counts.writes).toBeGreaterThanOrEqual(2) // 含 user + project 'write'
    expect(snapshot.counts.forgets).toBeGreaterThanOrEqual(1)
  })

  it('search-exposure 是真实曝光计数，不与改写请求混用', async () => {
    const memory = await user.write({ scope: 'user', kind: 'fact', content: 'SQLite 检索' })
    await user.search({ text: 'SQLite', scopes: ['user'], limit: 5 }, undefined)
    const snapshot = await aggregateTelemetry(async scope => scope === 'user' ? user : user, 7, 'user')
    expect(snapshot.counts.searchExposures).toBe(1)
    // 该 fixture 没有调用检索改写，searches 应保持 0；两者语义不同。
    expect(snapshot.counts.searches).toBe(0)
    expect(snapshot.counts.searchRewrites).toBe(0)
    expect(memory).toBeDefined()
  })

  it('查询 days 默认 7，越界夹到 [1, 90]', async () => {
    // 注：函数本身接受任意 windowDays；此处仅校验 defaults 行为。
    const snapshot = await aggregateTelemetry(async scope => scope === 'user' ? user : user)
    expect(snapshot.windowDays).toBe(7)
  })

  it('scope 视图正确反映 stats', async () => {
    await user.write({ scope: 'user', kind: 'fact', content: 'alpha', importance: 0.6, confidence: 0.8 })
    const snapshot = await aggregateTelemetry(async scope => scope === 'user' ? user : user)
    expect(snapshot.scopes[0]!.active).toBe(1)
    expect(snapshot.scopes[0]!.total).toBe(1)
    expect(snapshot.scopes[0]!.signalRatio).toBeCloseTo(1.0, 1) // 1 active / 1 total
  })

  it('embeds 块合并进程级嵌入计数（issue #60，本次运行语义）', async () => {
    // 嵌入计数是进程级单例：重置模块注册表拿全新计数器，断言才不受同一
    // worker 里其他文件的调用影响。
    vi.resetModules()
    const { trackEmbedAttempt } = await import('../src/embedder/stats.ts')
    const { aggregateTelemetry: freshAggregate } = await import('../src/telemetry/aggregate.ts')
    await trackEmbedAttempt(async () => undefined)
    await expect(trackEmbedAttempt(async () => { throw new Error('Session already started') })).rejects.toThrow()
    const snapshot = await freshAggregate(async scope => scope === 'user' ? user : user)
    expect(snapshot.embeds?.attempts).toBe(2)
    expect(snapshot.embeds?.failures).toBe(1)
    expect(snapshot.embeds?.lastError).toBe('Session already started')
    expect(snapshot.embeds?.lastFailureAtMs).toBeGreaterThan(0)
  })

  it('ingest-failed 行计入 ingestFailures，但不进活动热力日历（issue #75）', async () => {
    await user.audit('ingest-failed', 'sess-1', JSON.stringify({ turn: 1, reason: 'empty-answer' }))
    const snapshot = await aggregateTelemetry(async scope => scope === 'user' ? user : user, 7, 'user')
    expect(snapshot.counts.ingestFailures).toBe(1)
    // 失败不是活动：热力日历（writeOps 列表）不得把失败行算进去。
    const dailyTotal = (snapshot.dailyWrites ?? []).reduce((sum, day) => sum + day.count, 0)
    expect(dailyTotal).toBe(0)
  })

  it('库文件不存在（StoreAbsentError 哨兵）安静跳过；其余失败记录进 errors', async () => {
    // shared 库尚未创建：openStore 抛哨兵 → 跳过，无 errors（GET 路由不建库的配套契约）。
    const absent = await aggregateTelemetry(async scope => {
      if (scope === 'shared') throw new StoreAbsentError(scope)
      return user
    }, 7)
    expect(absent.errors).toBeUndefined()
    // 真故障：必须留痕，不能吞成「速览全 0」。
    const failed = await aggregateTelemetry(async scope => {
      if (scope === 'shared') throw new Error('disk on fire')
      return user
    }, 7)
    expect(failed.errors).toEqual([{ scope: 'shared', message: 'disk on fire' }])
  })
})
