import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'

/** 直接往 edges 表插一行（绕过 store：模拟 0.13.23 之前的遗留自环数据）。 */
async function insertEdgeRaw(dbPath: string, from: string, to: string, type: string): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(dbPath)
  try {
    raw.prepare('INSERT INTO edges (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)').run(from, to, type, Date.now())
  } finally {
    raw.close()
  }
}

async function edgeRows(dbPath: string): Promise<{ from_id: string; to_id: string; type: string }[]> {
  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return raw.prepare('SELECT from_id, to_id, type FROM edges').all() as unknown as { from_id: string; to_id: string; type: string }[]
  } finally {
    raw.close()
  }
}

let dir: string
let store: EngramStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-governance-'))
  store = await openEngramStore(join(dir, 'user.db'))
})

afterEach(async () => {
  await store.close()
  await rm(dir, { recursive: true, force: true })
})

describe('contradiction governance', () => {
  it('lists only active contradicts pairs and preserves stable identity', async () => {
    const first = await store.write({ scope: 'user', kind: 'fact', content: '仓库在杭州' })
    const second = await store.write({ scope: 'user', kind: 'fact', content: '仓库在上海' })
    const archived = await store.write({ scope: 'user', kind: 'fact', content: '旧仓库在北京' })
    await store.linkEdge(first.id, second.id, 'contradicts')
    await store.linkEdge(first.id, archived.id, 'contradicts')
    await store.forget(archived.id)

    const items = await store.listContradictions(50)
    expect(items).toHaveLength(1)
    expect(items[0]?.first.memoryId).toBe(first.memoryId)
    expect(items[0]?.second.memoryId).toBe(second.memoryId)
    expect(items[0]?.createdAt).toBeGreaterThan(0)
  })

  it('dismiss rewrites contradicts to related and writes a governance audit row', async () => {
    const first = await store.write({ scope: 'user', kind: 'fact', content: '偏好命令行' })
    const second = await store.write({ scope: 'user', kind: 'preference', content: '偏好 GUI' })
    await store.linkEdge(first.id, second.id, 'contradicts')

    const result = await store.resolveContradiction({
      firstId: first.id,
      secondId: second.id,
      action: 'dismiss',
    })
    expect(result.dismissed).toBe(true)
    expect(await store.listContradictions(50)).toEqual([])
    const view = await store.review(first.id)
    expect(view?.related.map(id => String(id))).toEqual([String(second.id)])
    expect(view?.contradicts).toEqual([])
    const operations = (await store.recentOps(10)).filter(op => op.op === 'governance')
    expect(operations).toHaveLength(1)
    expect(operations[0]?.detail).toContain('"action":"dismiss"')
  })

  it('forget-loser closes only the named loser and requires an actual pair', async () => {
    const first = await store.write({ scope: 'user', kind: 'fact', content: '端口是 3000' })
    const second = await store.write({ scope: 'user', kind: 'fact', content: '端口是 4000' })
    const unrelated = await store.write({ scope: 'user', kind: 'fact', content: '无关记忆' })
    await store.linkEdge(second.id, first.id, 'contradicts')

    const result = await store.resolveContradiction({
      firstId: first.id,
      secondId: second.id,
      action: 'forget-loser',
      loserId: first.id,
    })
    expect(result.dismissed).toBe(false)
    expect(result.forgotten?.id).toBe(first.id)
    expect((await store.get(first.id))?.status).toBe('forgotten')
    expect((await store.get(second.id))?.status).toBe('active')
    expect((await store.get(unrelated.id))?.status).toBe('active')
    expect(await store.listContradictions(50)).toEqual([])

    await expect(store.resolveContradiction({
      firstId: second.id,
      secondId: unrelated.id,
      action: 'dismiss',
    })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('linkEdge(a, a) 静默无操作：任何边型都不产生自环', async () => {
    const self = await store.write({ scope: 'user', kind: 'fact', content: '自环候选' })
    for (const type of ['contradicts', 'related', 'supports', 'refines', 'supersedes'] as const) {
      await store.linkEdge(self.id, self.id, type)
    }
    const edges = await store.exportAll()
    expect(edges.edges).toHaveLength(0)
  })

  it('listContradictions 不列出 SQL 直插的遗留自环', async () => {
    const node = await store.write({ scope: 'user', kind: 'fact', content: '仓库在杭州' })
    await insertEdgeRaw(join(dir, 'user.db'), String(node.id), String(node.id), 'contradicts')
    const items = await store.listContradictions(50)
    expect(items).toHaveLength(0)
  })

  it('遗留自环的裁决只删边：不遗忘节点，dismiss 也不造 related 自环', async () => {
    const node = await store.write({ scope: 'user', kind: 'fact', content: '端口是 3000' })
    await insertEdgeRaw(join(dir, 'user.db'), String(node.id), String(node.id), 'contradicts')

    const dismissed = await store.resolveContradiction({
      firstId: node.id,
      secondId: node.id,
      action: 'dismiss',
    })
    expect(dismissed.dismissed).toBe(true)
    expect(dismissed.forgotten).toBeUndefined()
    expect((await store.get(node.id))?.status).toBe('active')
    expect((await store.exportAll()).edges).toHaveLength(0)

    // forget-loser 路径同样只删边（两侧同 id，没有可遗忘的「输家」）。
    await insertEdgeRaw(join(dir, 'user.db'), String(node.id), String(node.id), 'contradicts')
    const closed = await store.resolveContradiction({
      firstId: node.id,
      secondId: node.id,
      action: 'forget-loser',
      loserId: node.id,
    })
    expect(closed.dismissed).toBe(false)
    expect(closed.forgotten).toBeUndefined()
    expect((await store.get(node.id))?.status).toBe('active')
    expect((await store.exportAll()).edges).toHaveLength(0)
  })

  it('开库清理删除遗留 contradicts 自环，保留正常矛盾边与其他边型的自环外行', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '甲条目' })
    const b = await store.write({ scope: 'user', kind: 'fact', content: '乙条目' })
    const path = join(dir, 'user.db')
    await store.close()
    await insertEdgeRaw(path, String(a.id), String(a.id), 'contradicts') // 遗留自环：应删
    await insertEdgeRaw(path, String(a.id), String(b.id), 'contradicts') // 正常矛盾：应留
    await insertEdgeRaw(path, String(b.id), String(b.id), 'related') // 其他边型：不属本清理
    store = await openEngramStore(path) as typeof store
    const edges = await edgeRows(path)
    expect(edges).toEqual([
      { from_id: String(a.id), to_id: String(b.id), type: 'contradicts' },
      { from_id: String(b.id), to_id: String(b.id), type: 'related' },
    ])
  })

  it('开库清理删了自环要留痕：op_log 恰好一行 edge-selfloop-cleanup，removed 数正确', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '甲条目' })
    const b = await store.write({ scope: 'user', kind: 'fact', content: '乙条目' })
    const path = join(dir, 'user.db')
    await store.close()
    await insertEdgeRaw(path, String(a.id), String(a.id), 'contradicts') // 遗留自环：应删并留痕
    await insertEdgeRaw(path, String(a.id), String(b.id), 'contradicts') // 正常矛盾：应留，不计入 removed
    store = await openEngramStore(path) as typeof store
    const cleanups = (await store.recentOps(100)).filter(op => op.op === 'edge-selfloop-cleanup')
    expect(cleanups).toHaveLength(1)
    expect(cleanups[0]?.targetId).toBe('AUX')
    expect(JSON.parse(cleanups[0]!.detail!)).toEqual({ removed: 1, type: 'contradicts' })

    // 重复开库：自环早已清光（changes=0），干净开库不再写第二行。
    await store.close()
    store = await openEngramStore(path) as typeof store
    expect((await store.recentOps(100)).filter(op => op.op === 'edge-selfloop-cleanup')).toHaveLength(1)
  })

  it('干净库开库不写 edge-selfloop-cleanup：no-op 不留痕', async () => {
    // beforeEach 刚开过库：清理跑过一次但没删任何行，op_log 里不该有这条 op。
    expect((await store.recentOps(100)).filter(op => op.op === 'edge-selfloop-cleanup')).toHaveLength(0)
  })
})
