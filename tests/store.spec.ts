import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openEngramStore } from '../src/store/sqlite.ts'
import { asMemoryId } from '../src/types.ts'
import type { MemoryRecord } from '../src/types.ts'
import type { EngramStore } from '../src/store/interface.ts'

let dir: string
let store: EngramStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-'))
  store = await openEngramStore(join(dir, 'user.db'))
})
afterEach(async () => {
  await store.close()
})

describe('EngramStore (sqlite)', () => {
  it('write 后可 get，字段完整', async () => {
    const record = await store.write({ scope: 'user', kind: 'preference', content: '用户偏好简体中文回复', importance: 0.8 })
    const fetched = await store.get(record.id)
    expect(fetched?.content).toBe('用户偏好简体中文回复')
    expect(fetched?.status).toBe('active')
    expect(fetched?.accessCount).toBe(0)
    expect(fetched?.sourceSessionId).toBeNull()
  })

  it('list 按 redacted 标记过滤（三态）', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '密钥 [REDACTED:api-key] 已脱敏' })
    await store.write({ scope: 'user', kind: 'fact', content: '部署在 4000 端口' })
    await store.write({ scope: 'user', kind: 'fact', content: '普通条目' })
    const all = await store.list({ scope: 'user', limit: 10, offset: 0 })
    expect(all.total).toBe(3)
    const only = await store.list({ scope: 'user', redacted: true, limit: 10, offset: 0 })
    expect(only.total).toBe(1)
    expect(only.records[0]?.content).toContain('[REDACTED:api-key]')
    const none = await store.list({ scope: 'user', redacted: false, limit: 10, offset: 0 })
    expect(none.total).toBe(2)
    expect(none.records.some(record => record.content.includes('[REDACTED:'))).toBe(false)
  })

  it('stats 统计含脱敏标记条目数', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '密钥 [REDACTED:api-key] 已脱敏' })
    await store.write({ scope: 'user', kind: 'fact', content: '普通条目' })
    const stats = await store.stats()
    expect(stats.total).toBe(2)
    expect(stats.redacted).toBe(1)
  })

  it('reportOutcome 更新效果并联动 confidence（提权/降权/夹逼）', async () => {
    const skill = await store.write({ scope: 'user', kind: 'skill', content: '部署前先跑 typecheck 再跑 test', importance: 0.7 })
    const up = await store.reportOutcome(skill.id, 'success')
    expect(up?.outcome).toBe('success')
    expect(up!.confidence).toBeCloseTo(0.55, 5) // 0.5 + 0.05
    const down = await store.reportOutcome(skill.id, 'failure')
    expect(down?.outcome).toBe('failure')
    expect(down!.confidence).toBeCloseTo(0.45, 5) // 0.55 - 0.1
    // 边界夹逼：连续失败到 0 不为负
    for (let index = 0; index < 10; index++) {
      await store.reportOutcome(skill.id, 'failure')
    }
    const floor = await store.reportOutcome(skill.id, 'failure')
    expect(floor!.confidence).toBe(0)
    // 不存在 id 返回 undefined（不抛错）
    expect(await store.reportOutcome('mem-missing' as never, 'success')).toBeUndefined()
  })

  it('空 content loud 失败', async () => {
    await expect(store.write({ scope: 'user', kind: 'fact', content: '   ' })).rejects.toThrow(/content/)
  })

  it('FTS 检索命中中文 2 字查询', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '项目使用 pnpm 管理依赖' })
    const result = await store.search({ text: 'pnpm', scopes: ['user'] }, undefined)
    expect(result.degraded).toBe(true)
    expect(result.hits.length).toBe(1)
    expect(result.hits[0]!.via).toBe('fts')
  })

  it.each(['related', 'supports', 'refines'] as const)('search 沿 %s 出边扩展一跳，保留来源、半分与曝光顺序', async (type) => {
    const seed = await store.write({ scope: 'user', kind: 'fact', content: '索引锚点' })
    const next = await store.write({ scope: 'user', kind: 'fact', content: '发布流程' })
    const other = await store.write({ scope: 'user', kind: 'fact', content: '备份策略' })
    await store.linkEdge(seed.id, next.id, type)
    await store.linkEdge(next.id, other.id, type)
    await store.linkEdge(other.id, seed.id, type)
    const { hits } = await store.search({ text: '锚点', scopes: ['user'] }, undefined)
    expect(hits.map(hit => hit.record.id)).toEqual([seed.id, next.id])
    expect(hits[0]!.viaEdge).toBeUndefined()
    expect(hits[1]!.viaEdge).toEqual({ from: seed.id, type })
    expect(hits[1]!.score).toBeCloseTo(hits[0]!.score / 2, 8)
    const [exposure] = await store.recentOps(1)
    expect(JSON.parse(exposure!.detail!).ids).toEqual([seed.id, next.id])
  })

  it('search 扩展遵守房间、作用域、状态和边类型，不重复直接命中', async () => {
    await store.close()
    store = await openEngramStore(join(dir, 'user.db'), undefined, { autoSlot: false, reviewScheduling: false })
    const slot = { room: 'fact', index: 1 }
    const seed = await store.write({ scope: 'user', kind: 'fact', content: '锚点', slot })
    const allowed = await store.write({ scope: 'user', kind: 'fact', content: '同室', slot: { room: 'fact', index: 2 } })
    const direct = await store.write({ scope: 'user', kind: 'fact', content: '锚点详情', slot: { room: 'fact', index: 3 } })
    const outside = await store.write({ scope: 'user', kind: 'fact', content: '别室', slot: { room: 'fact-2', index: 1 } })
    const unslotted = await store.write({ scope: 'user', kind: 'fact', content: '无房间' })
    const project = await store.write({ scope: 'project', kind: 'fact', content: '项目', slot: { room: 'fact', index: 4 } })
    const forgotten = await store.write({ scope: 'user', kind: 'fact', content: '已忘', slot: { room: 'fact', index: 5 } })
    const conflict = await store.write({ scope: 'user', kind: 'fact', content: '反例', slot: { room: 'fact', index: 6 } })
    await store.forget(forgotten.id)
    for (const target of [allowed, direct, outside, unslotted, project, forgotten]) {
      await store.linkEdge(seed.id, target.id, 'related')
    }
    await store.linkEdge(seed.id, conflict.id, 'contradicts')
    await store.linkEdge(seed.id, conflict.id, 'supersedes')
    const { hits } = await store.search({ text: '锚点', scopes: ['user'], rooms: ['fact'] }, undefined)
    expect(hits.map(hit => hit.record.id).sort()).toEqual([seed.id, direct.id, allowed.id].sort())
    expect(hits.flatMap(hit => hit.cues?.neighbors ?? [])).not.toContain(project.id)
    expect(hits.find(hit => hit.record.id === direct.id)!.viaEdge).toBeUndefined()
    expect(hits.find(hit => hit.record.id === allowed.id)!.viaEdge).toEqual({ from: seed.id, type: 'related' })
  })

  it('纯向量搜索的一跳命中继承最强来源的检索通道和分数', async () => {
    const first = await store.write({ scope: 'user', kind: 'fact', content: '甲' })
    const second = await store.write({ scope: 'user', kind: 'fact', content: '乙' })
    const target = await store.write({ scope: 'user', kind: 'fact', content: '丙' })
    // 刻意令最相似的来源在主键顺序上排最后。
    const [weak, strong] = first.id < second.id ? [first.id, second.id] as const : [second.id, first.id] as const
    const vector = new Float32Array([1, 0])
    await store.attachEmbeddings([{ id: strong, embedding: vector }, { id: weak, embedding: new Float32Array([1, 1]) }])
    await store.linkEdge(weak, target.id, 'supports')
    await store.linkEdge(strong, target.id, 'related')
    const { hits } = await store.search({ text: 'unmatched', scopes: ['user'] }, vector)
    expect(hits.map(hit => hit.record.id)).toEqual([strong, weak, target.id])
    expect(hits[2]!.via).toBe('vec')
    expect(hits[2]!.viaEdge).toEqual({ from: strong, type: 'related' })
    expect(hits[2]!.score).toBeCloseTo(hits[0]!.score / 2, 8)
  })

  it('直接命中之间的多条边不挤掉新的邻居', async () => {
    const seed = await store.write({ scope: 'user', kind: 'fact', content: '锚点' })
    const others = []
    for (let i = 0; i < 12; i++) {
      others.push(await store.write({ scope: 'user', kind: 'fact', content: `记录${i}` }))
    }
    // 主键顺序靠后的唯一新邻居，前面都是已经直接命中的目标。
    others.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    const target = others.pop()!
    for (const row of others) {
      for (const type of ['related', 'supports', 'refines'] as const) await store.linkEdge(seed.id, row.id, type)
    }
    await store.linkEdge(seed.id, target.id, 'related')
    const vector = new Float32Array([1, 0])
    await store.attachEmbeddings(others.map(row => ({ id: row.id, embedding: vector })))
    const { hits } = await store.search({ text: '锚点', scopes: ['user'], limit: 20 }, vector)
    expect(hits.find(hit => hit.record.id === target.id)?.viaEdge).toEqual({ from: seed.id, type: 'related' })
  })

  it('中文 2 字查询命中（2-gram 切词）', async () => {
    await store.write({ scope: 'user', kind: 'decision', content: '部署端口改为 4000' })
    const result = await store.search({ text: '端口', scopes: ['user'] }, undefined)
    expect(result.hits.length).toBe(1)
  })

  // Мисматч размерности — не повод терять keyword-поиск (запрос автора по PR #21):
  // база со старыми векторами обязана отдавать найденное по словам и говорить,
  // что семантическая дорога не участвовала. Запись при этом отвергается осознанно.
  it('мисматч размерности: поиск keyword-only с degraded, запись отвергается', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: 'alpha 512', embedding: new Float32Array(512).fill(0.1) })
    const result = await store.search({ text: 'alpha', scopes: ['user'] }, new Float32Array(384).fill(0.1))
    expect(result.degraded).toBe(true)
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]!.via).toBe('fts')

    await expect(store.write({
      scope: 'user',
      kind: 'fact',
      content: 'новая модель, старая база',
      embedding: new Float32Array(384).fill(0.1),
    })).rejects.toMatchObject({ code: 'EMBEDDER_DIMENSION_MISMATCH' })
  })

  it('向量道与 FTS 道融合，via=both 且 degraded=false', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: 'alpha 内容说明', embedding: new Float32Array(512).fill(0.1) })
    const vec = new Float32Array(512).fill(0.1)
    const result = await store.search({ text: 'alpha', scopes: ['user'] }, vec)
    expect(result.degraded).toBe(false)
    expect(result.hits[0]!.via).toBe('both')
  })

  it('向量道低于语义门槛的条目不出现', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '完全无关的内容词', embedding: new Float32Array(512).fill(0.4) })
    // 查询与内容无共享 2-gram，且查询向量与内容向量方向相反（余弦 < 门槛）。
    const vec = new Float32Array(512).fill(-0.4)
    const result = await store.search({ text: '量子纠缠', scopes: ['user'] }, vec)
    expect(result.hits).toHaveLength(0)
  })

  it('维度由第一次写入定下：异维向量拒收，异维查询也拒收', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '第一条带向量的记忆', embedding: new Float32Array(384).fill(0.1) })
    // 换模型后写进来的向量与库中不可比：拒绝写入，而不是截断之后当成相似。
    await expect(store.write({ scope: 'user', kind: 'fact', content: '换了模型的向量', embedding: new Float32Array(512).fill(0.1) }))
      .rejects.toMatchObject({ code: 'EMBEDDER_DIMENSION_MISMATCH' })
    await expect(store.nearestNeighbor(new Float32Array(512).fill(0.1)))
      .rejects.toMatchObject({ code: 'EMBEDDER_DIMENSION_MISMATCH' })
    const same = await store.write({ scope: 'user', kind: 'fact', content: '同维度的写回', embedding: new Float32Array(384).fill(0.1) })
    expect(same.id).toBeTruthy()
  })

  it('库的维度由多数派向量决定，少量异维残留不定库', async () => {
    // 三条 384 的记忆，再把最早的一条直接改成 512：这就是换模型后留下的孤儿行的样子
    // （写入路径拒收异维，所以只有直接写文件才造得出来）。
    const stray = await store.write({ scope: 'user', kind: 'fact', content: '将来变成孤儿的条目', embedding: new Float32Array(384).fill(0.1) })
    await store.write({ scope: 'user', kind: 'fact', content: '多数派二', embedding: new Float32Array(384).fill(0.2) })
    await store.write({ scope: 'user', kind: 'fact', content: '多数派三', embedding: new Float32Array(384).fill(0.3) })
    await store.close()
    const raw = new DatabaseSync(join(dir, 'user.db'))
    raw.prepare('UPDATE nodes SET embedding = ? WHERE id = ?')
      .run(new Uint8Array(new Float32Array(512).fill(0.4).buffer), stray.id)
    raw.close()
    store = await openEngramStore(join(dir, 'user.db'))
    // 若库的维度取「随便读到的一行」（第一条正是孤儿行），384 的写入会被误拒。
    const same = await store.write({ scope: 'user', kind: 'fact', content: '同维度写回', embedding: new Float32Array(384).fill(0.5) })
    expect(same.id).toBeTruthy()
    await expect(store.write({ scope: 'user', kind: 'fact', content: '异维写入', embedding: new Float32Array(512).fill(0.5) }))
      .rejects.toMatchObject({ code: 'EMBEDDER_DIMENSION_MISMATCH' })
  })

  it('转换向量后维度缓存跟着重算：新维度的写入不再被旧维度挡住', async () => {
    // 转换（rewriteVectors）把库里向量换成新维度后，维度缓存必须跟着重算。
    // 否则缓存里还是旧维度，后续写入会以「库里是 512 维」为由拒掉 384 维的写入——
    // 错误信息还会说反话：库里其实已经是 384 维了。
    const before = await store.write({ scope: 'user', kind: 'fact', content: '转换前', embedding: new Float32Array(512).fill(0.5) })
    await store.rewriteVectors([{ table: 'nodes', vector: 'embedding', id: before.id, embedding: new Float32Array(384).fill(0.5) }])
    const after = await store.write({ scope: 'user', kind: 'fact', content: '转换后', embedding: new Float32Array(384).fill(0.5) })
    expect(after.id).toBeTruthy()
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('换模遇到 %s 时整批回滚，仍可按新维度重试', async invalid => {
    const original = new Float32Array([1, 0])
    const node = await store.write({ scope: 'user', kind: 'fact', content: '转换前的记忆', embedding: original })
    const observation = await store.createObservation({ scope: 'user', belief: '转换前的信念', sourceIds: [node.id], embedding: original })
    const next = new Float32Array([0, 1, 0])
    const first = { table: 'nodes', vector: 'embedding', id: node.id, embedding: next }
    const second = { table: 'observations', vector: 'embedding', id: observation.id, embedding: next }

    await expect(store.rewriteVectors([first, { ...second, embedding: new Float32Array([0, 1, invalid]) }]))
      .rejects.toMatchObject({ code: 'EMBEDDER_INVALID_VECTOR' })
    expect((await store.vectorsFor([node.id])).get(node.id)).toEqual(original)

    await expect(store.rewriteVectors([first, second])).resolves.toBe(2)
    expect((await store.vectorsFor([node.id])).get(node.id)).toEqual(next)
  })

  it('update 建立 supersedes 链且旧条目退出检索', async () => {
    const old = await store.write({ scope: 'user', kind: 'fact', content: '端口是 3000' })
    const next = await store.update({ id: old.id, scope: 'user', kind: 'fact', content: '端口改为 4000' })
    expect((await store.get(old.id))?.status).toBe('archived')
    const result = await store.search({ text: '端口', scopes: ['user'] }, undefined)
    expect(result.hits.map(hit => hit.record.id)).toEqual([next.id])
    expect(result.hits[0]!.record.content).toContain('4000')
  })

  it('update 不存在的条目 loud 失败', async () => {
    await expect(store.update({ id: asMemoryId('nope'), scope: 'user', kind: 'fact', content: 'x' })).rejects.toThrow(/不存在/)
  })

  it('forget/restore 往返', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '待删除条目' })
    expect((await store.forget(record.id)).status).toBe('forgotten')
    expect(await store.get(record.id)).toBeDefined()
    expect((await store.restore(record.id)).status).toBe('active')
    const result = await store.search({ text: '待删除', scopes: ['user'] }, undefined)
    expect(result.hits).toHaveLength(1)
  })

  it('检索命中不再强化：重复 search 不改 confidence/accessCount/lastAccessedAt（曝光≠反馈）', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '访问计数条目', confidence: 0.5 })
    const first = await store.search({ text: '访问计数', scopes: ['user'] }, undefined)
    expect(first.hits[0]!.record.accessCount).toBe(0)
    expect(first.hits[0]!.record.confidence).toBeCloseTo(0.5, 5)
    const before = await store.get(record.id)
    await new Promise(resolve => setTimeout(resolve, 3))
    const second = await store.search({ text: '访问计数', scopes: ['user'] }, undefined)
    expect(second.hits[0]!.record.accessCount).toBe(0)
    expect(second.hits[0]!.record.confidence).toBeCloseTo(0.5, 5)
    // 落库值同样不动：曝光不伪造「最近访问」（衰减/recency boost 的判据不被读取污染）。
    const after = await store.get(record.id)
    expect(after!.accessCount).toBe(before!.accessCount)
    expect(after!.lastAccessedAt).toBe(before!.lastAccessedAt)
  })

  it('search-exposure 曝光审计：一次 search 一行，命中 id 可追踪，query 原文与正文不落日志', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '曝光审计条目正文' })
    await store.search({ text: '曝光审计 敏感查询词', scopes: ['user'] }, undefined)
    await store.search({ text: '曝光审计 敏感查询词', scopes: ['user'] }, undefined)
    const exposures = (await store.recentOps(20)).filter(op => op.op === 'search-exposure')
    expect(exposures).toHaveLength(2)
    for (const exposure of exposures) {
      expect(exposure.targetId).toBe('AUX')
      const detail = JSON.parse(exposure.detail!) as { ids: string[]; scopes: string[]; limit: number; degraded: boolean; q: string }
      // 去重后的命中 id（scores 以 id 为键，天然去重）+ 检索元数据。
      expect(detail.ids).toEqual([String(record.id)])
      expect(detail.scopes).toEqual(['user'])
      expect(detail.limit).toBe(8)
      // queryVector 缺省 = 语义道不可用，degraded 如实入账（曝光元数据反映真实检索状况）。
      expect(detail.degraded).toBe(true)
      expect(detail.q).toMatch(/^[0-9a-f]{12}$/)
      // 敏感内容不进 op_log：query 原文与命中正文都不出现。
      expect(exposure.detail).not.toContain('敏感查询词')
      expect(exposure.detail).not.toContain('曝光审计条目正文')
    }
  })

  it('真实反馈与曝光解耦：search 不提权，reportOutcome 仍独立生效', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '反馈解耦条目', confidence: 0.5 })
    await store.search({ text: '反馈解耦', scopes: ['user'] }, undefined)
    expect((await store.get(record.id))!.confidence).toBeCloseTo(0.5, 5)
    const rewarded = await store.reportOutcome(record.id, 'success')
    expect(rewarded!.confidence).toBeCloseTo(0.55, 5)
    // exposure 行与 outcome-report 行并存且是两种 op：审计上分得开。
    const ops = await store.recentOps(20)
    expect(ops.some(op => op.op === 'search-exposure')).toBe(true)
    expect(ops.some(op => op.op === 'outcome-report' && op.targetId === record.id)).toBe(true)
  })

  it('topActive 按 importance 倒序', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '低重要性', importance: 0.2 })
    await store.write({ scope: 'user', kind: 'fact', content: '高重要性', importance: 0.9 })
    const top = await store.topActive('user', 1)
    expect(top[0]!.content).toBe('高重要性')
  })

  it('topActive 同 importance 并列时按 created_at DESC, id ASC 决出次序，confidence 不再参与排序（#53）', async () => {
    vi.useFakeTimers()
    try {
      // 同 importance（缺省 0.5），按时间先后写入：r1 最旧且 confidence 最高（模拟手写缺省），
      // r2/r3 较新且 confidence 低（模拟摄取/蒸馏侧缺省）。旧排序下 r1 会凭 confidence 霸榜。
      vi.setSystemTime(Date.parse('2026-11-01T10:00:00Z'))
      const r1 = await store.write({ scope: 'user', kind: 'fact', content: '旧·高confidence', confidence: 0.9 })
      vi.setSystemTime(Date.parse('2026-11-02T10:00:00Z'))
      const r2 = await store.write({ scope: 'user', kind: 'fact', content: '中·低conf', confidence: 0.2 })
      vi.setSystemTime(Date.parse('2026-11-03T10:00:00Z'))
      const r3 = await store.write({ scope: 'user', kind: 'fact', content: '新·低conf', confidence: 0.2 })
      // 同秒（但不同毫秒戳）写入两条同 importance 条目：created_at 并列，只剩 id ASC 可决出次序。
      vi.setSystemTime(Date.parse('2026-11-03T10:00:01Z'))
      const tieA = await store.write({ scope: 'user', kind: 'fact', content: '并列A', confidence: 0.2 })
      const tieB = await store.write({ scope: 'user', kind: 'fact', content: '并列B', confidence: 0.9 })
      // 新排序（importance DESC, created_at DESC, id ASC）下第 3 位起是 r3/r2，r1 最旧被截掉；
      // 旧排序（confidence DESC）会让 r1（conf 0.9）与并列B（0.9）霸榜——此断言可区分新旧。
      // id ASC 决出并列胜者（tieB conf 0.9 更高，旧排序下必胜——新排序只看 id）
      const tieWinner = String(tieA.id) < String(tieB.id) ? tieA : tieB
      const first = await store.topActive('user', 3)
      // r1 最旧被截掉；并列对两条都入池（同 created_at 整组都在截断点之前）。
      // 旧排序（confidence DESC）会让 r1（conf 0.9）与并列B（0.9）霸榜——此断言可区分新旧。
      expect(first.some(r => r.id === r1.id)).toBe(false)
      expect(new Set(first.map(r => r.id))).toEqual(new Set([tieA.id, tieB.id, r3.id]))
      // limit=4 才轮到 r2（第 4 位）；r1 最旧，limit=4 也进不来——新近序整体成立
      const wider = await store.topActive('user', 4)
      expect(new Set(wider.map(r => r.id))).toEqual(new Set([tieA.id, tieB.id, r3.id, r2.id]))
      // 并列胜者由 id ASC 决出——与 confidence 无关（tieB conf 0.9 更高，旧排序下必胜）
      expect(first[0]!.id).toBe(tieWinner.id)
      // LIMIT 截断正落并列区（limit=1）：只取 id 较小者，与 confidence 无关。
      const head = await store.topActive('user', 1)
      expect(head.map(r => r.id)).toEqual([tieWinner.id])
      // 重复调用结果一致（SQLite 无 tiebreak 不保证并列顺序稳定）
      const again = await store.topActive('user', 3)
      expect(again.map(r => r.id)).toEqual(first.map(r => r.id))
    } finally {
      vi.useRealTimers()
    }
  })

  it('importance/confidence 落库前收口到 [0,1]（NaN 取备用值）——审计 P2-14', async () => {
    // 工具层不检查（engram_save 直收模型给的数），库层是最后一道闸：越界值霸榜 topActive。
    const over = await store.write({ scope: 'user', kind: 'fact', content: '越界重要性', importance: 42, confidence: 7 })
    expect(over.importance).toBe(1)
    expect(over.confidence).toBe(1)
    const nan = await store.write({ scope: 'user', kind: 'fact', content: '非有限重要性', importance: Number.NaN })
    expect(nan.importance).toBe(0.5)
    const negative = await store.write({ scope: 'user', kind: 'fact', content: '负重要性', importance: -3 })
    expect(negative.importance).toBe(0)
    const top = await store.topActive('user', 3)
    expect(top[0]!.content).toBe('越界重要性')
    // update 路径同闸：新 importance 收口，旧值兜底。
    const updated = await store.update({ id: nan.id, scope: 'user', kind: 'fact', content: '改后内容', importance: 99 })
    expect(updated.importance).toBe(1)
  })

  it('op_log 建有三个查询索引（op+detail / target_id / at）——审计 N1', async () => {
    // 与维度测试同一范式：另开只读连接看物理 schema，不经过被测对象自己嘴里的话。
    await store.close()
    const raw = new DatabaseSync(join(dir, 'user.db'))
    const indexes = (raw.prepare('PRAGMA index_list(op_log)').all() as unknown as { name: string }[]).map(row => row.name)
    raw.close()
    store = await openEngramStore(join(dir, 'user.db'))
    expect(indexes).toContain('op_log_op_detail')
    expect(indexes).toContain('op_log_target')
    expect(indexes).toContain('op_log_at')
  })

  it('timeline 按 createdAt 倒序且 topic 过滤', async () => {
    const a = await store.write({ scope: 'user', kind: 'episode', content: '事件 A 描述' })
    await new Promise(resolve => setTimeout(resolve, 3))
    const b = await store.write({ scope: 'user', kind: 'episode', content: '事件 B 描述' })
    const rows = await store.timeline({ scopes: ['user'] })
    expect(rows.map(row => row.id)).toEqual([b.id, a.id])
    const filtered = await store.timeline({ scopes: ['user'], topic: 'B' })
    expect(filtered.map(row => row.id)).toEqual([b.id])
  })

  it('purge 物理清空', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '将被清除' })
    await store.purge()
    const result = await store.search({ text: '清除', scopes: ['user'] }, undefined)
    expect(result.hits).toHaveLength(0)
    expect(await store.topActive('user', 10)).toHaveLength(0)
  })

  it('schema 版本不兼容时拒绝打开', async () => {
    const path = join(dir, 'bad.db')
    const bad = await openEngramStore(path)
    await bad.close()
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path)
    db.prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'").run()
    db.close()
    await expect(openEngramStore(path)).rejects.toThrow(/schema/i)
  })

  it('v2 旧库打开时自动迁移到最新 schema（保数据）', async () => {
    const path = join(dir, 'migrate.db')
    // 先用当前版本建库写入数据，再手工把 schema_version 改回 v2（SQLite 不支持 DROP COLUMN，
    // 测试通过迁移脚本的 ALTER/CREATE 路径保证 outcome/revisions/imagery_json 都被加上）。
    const legacy = await openEngramStore(path)
    const record = await legacy.write({ scope: 'user', kind: 'skill', content: '迁移前写入的技能' })
    await legacy.close()
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path)
    db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run()
    db.close()
    const migrated = await openEngramStore(path)
    const fetched = await migrated.get(record.id)
    expect(fetched?.content).toBe('迁移前写入的技能')
    expect(fetched?.outcome).toBeUndefined()
    // 审计 F17 修复：升版快照用 VACUUM INTO 生成一致性文件，而不是拷贝可能缺 WAL 的主文件。
    const snapshot = new DatabaseSync(`${path}.pre-migration`, { readOnly: true })
    expect(snapshot.prepare("SELECT id FROM nodes WHERE content = '迁移前写入的技能'").get()).toBeDefined()
    snapshot.close()
    await migrated.close()
    const db2 = new DatabaseSync(path)
    const version = (db2.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as unknown as { value: string }).value
    db2.close()
    expect(version).toBe('15')
  })

  it('v3 库打开时顺序迁移到 v5（数据保留，修订表可用）', async () => {
    const path = join(dir, 'migrate-v3.db')
    const legacy = await openEngramStore(path)
    const record = await legacy.write({ scope: 'user', kind: 'fact', content: 'v3 时代条目' })
    await legacy.close()
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path)
    // 仅降级 schema_version；不删 outcome 列（v3 已存在 outcome，但少了 revisions/imagery_json）。
    db.exec('DROP TABLE nodes_revisions')
    db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run()
    db.close()
    const migrated = await openEngramStore(path)
    expect((await migrated.get(record.id))?.content).toBe('v3 时代条目')
    // 迁移后修订表可用：update 写快照并可回读。
    await migrated.update({ id: record.id, scope: 'user', kind: 'fact', content: 'v5 修订内容' })
    const view = await migrated.review(record.id)
    expect(view?.revisions.map(rev => rev.content)).toEqual(['v3 时代条目'])
    await migrated.close()
  })

  it('asMemoryId 品牌化 id 可透传 get', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '品牌 id' })
    expect((await store.get(asMemoryId(record.id)))?.id).toBe(record.id)
  })

  it('v15：update 继承稳定 memoryId，getMemory 解析当前修订，revision 链按身份聚合', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: 'v15 初版' })
    expect(a.memoryId).toBe(a.id)
    const b = await store.update({ id: a.id, scope: 'user', kind: 'fact', content: 'v15 修正' })
    expect(b.memoryId).toBe(a.memoryId)
    expect(b.id).not.toBe(a.id)

    expect((await store.getMemory(a.memoryId))?.id).toBe(b.id)
    expect((await store.get(b.id))?.memoryId).toBe(a.memoryId)
    const view = await store.review(b.id)
    expect(view?.record.memoryId).toBe(a.memoryId)
    expect(view?.revisions.map(rev => rev.content)).toEqual(['v15 初版'])

    // 回滚旧 revision 时同一逻辑身份只允许一个 active；旧方向边改为 restore → b。
    await store.restore(a.id)
    expect((await store.get(a.id))?.status).toBe('active')
    expect((await store.get(b.id))?.status).toBe('archived')
    expect((await store.getMemory(a.memoryId))?.id).toBe(a.id)
    expect((await store.review(a.id))?.supersedes.map(id => String(id))).toEqual([String(b.id)])
  })
})

describe('修订历史与操作流（schema v4）', () => {
  let dir: string
  let store: EngramStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'engram-rev-'))
    store = await openEngramStore(join(dir, 'user.db'))
  })
  afterEach(async () => {
    await store.close()
  })

  it('update 归档旧条目前写内容快照，review 返回修订历史', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '端口是 3000', importance: 0.6 })
    const b = await store.update({ id: a.id, scope: 'user', kind: 'fact', content: '端口改为 4000' })
    const c = await store.update({ id: b.id, scope: 'user', kind: 'fact', content: '端口改为 5000' })
    // 快照记录的是被取代条目自己的旧内容；链式修订各自留痕。
    // v15 起 revisions 按稳定 memory_id 聚合：任一 revision 都能看完整链。
    expect((await store.review(a.id))?.revisions.map(rev => rev.content)).toEqual(['端口改为 4000', '端口是 3000'])
    expect((await store.review(a.id))!.revisions[0]!.kind).toBe('fact')
    expect((await store.review(a.id))!.revisions[0]!.importance).toBe(0.6)
    expect((await store.review(a.id))!.revisions[0]!.supersededAt).toBeGreaterThan(0)
    expect((await store.review(b.id))?.revisions.map(rev => rev.content)).toEqual(['端口改为 4000', '端口是 3000'])
    expect((await store.review(c.id))?.revisions.map(rev => rev.content)).toEqual(['端口改为 4000', '端口是 3000'])
    // 链路完整：c 超越 b，b 超越 a。
    expect((await store.review(c.id))?.supersedes.map(id => String(id))).toEqual([String(b.id)])
    expect((await store.review(a.id))?.supersededBy.map(id => String(id))).toEqual([String(b.id)])
  })

  it('未被修订过的条目修订历史为空', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '从未修订' })
    const view = await store.review(record.id)
    expect(view?.revisions).toEqual([])
  })

  it('recentOps 返回最近操作（倒序，跨类型）', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '操作流条目' })
    await store.forget(a.id)
    const ops = await store.recentOps(10)
    expect(ops.length).toBeGreaterThanOrEqual(2)
    expect(ops[0]!.op).toBe('forget')
    expect(ops[0]!.targetId).toBe(a.id)
    expect(ops[ops.length - 1]!.op).toBe('write')
    // limit 生效。
    expect(await store.recentOps(1)).toHaveLength(1)
  })
})

describe('渐进式披露：getMany / neighbors', () => {
  let dir: string
  let store: EngramStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'engram-prog-'))
    store = await openEngramStore(join(dir, 'user.db'))
  })
  afterEach(async () => {
    await store.close()
  })

  it('getMany 按入参顺序返回，去重且缺失静默跳过', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '甲' })
    const b = await store.write({ scope: 'user', kind: 'fact', content: '乙' })
    const c = await store.write({ scope: 'user', kind: 'fact', content: '丙' })
    const missing = asMemoryId('00000000-0000-0000-0000-000000000000')
    const result = await store.getMany([c.id, a.id, c.id, missing, b.id])
    expect(result.map(r => r.content)).toEqual(['丙', '甲', '乙'])
  })

  it('neighbors 沿 related/supersedes/contradicts 走廊边 BFS 展开并去重起点', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '起点房间' })
    const b = await store.write({ scope: 'user', kind: 'fact', content: '一跳邻居' })
    const c = await store.write({ scope: 'user', kind: 'fact', content: '两跳邻居' })
    const d = await store.write({ scope: 'user', kind: 'fact', content: '与起点互斥' })
    await store.linkEdge(a.id, b.id, 'related')
    await store.linkEdge(b.id, c.id, 'refines')
    await store.linkEdge(a.id, d.id, 'contradicts')
    const ns1 = await store.neighbors(a.id, 1)
    expect(ns1.map(r => r.content).sort()).toEqual(['一跳邻居', '与起点互斥'])
    const ns2 = await store.neighbors(a.id, 2)
    expect(ns2.map(r => r.content)).toEqual(expect.arrayContaining(['一跳邻居', '两跳邻居', '与起点互斥']))
    expect(ns2).toHaveLength(3)
    // depth 越界：夹到 1-3（0 → 1、9 → 3）。
    expect(await store.neighbors(a.id, 0)).toHaveLength(2)
    expect(await store.neighbors(a.id, 9)).toHaveLength(3)
  })

  it('无邻居时返回空数组（不报错）', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '孤岛房间' })
    expect(await store.neighbors(a.id, 3)).toEqual([])
    expect(await store.getMany([])).toEqual([])
  })

  it('nearestNeighbor 返回余弦最高的 active 条目；空库 undefined；遗忘后不参与', async () => {
    expect(await store.nearestNeighbor(new Float32Array(512).fill(0.1))).toBeUndefined()
    const a = await store.write({ scope: 'user', kind: 'fact', content: '杭州的条目', embedding: new Float32Array(512).fill(0.1) })
    const b = await store.write({ scope: 'user', kind: 'fact', content: '完全无关的条目', embedding: new Float32Array(512).fill(-0.4) })
    const nearest = await store.nearestNeighbor(new Float32Array(512).fill(0.1))
    expect(nearest?.record.id).toBe(a.id)
    expect(nearest?.similarity).toBeCloseTo(1, 5)
    await store.forget(a.id)
    const after = await store.nearestNeighbor(new Float32Array(512).fill(0.1))
    expect(after?.record.id).toBe(b.id)
  })

  it('reinforce 强化置信度与访问计数并记 write-merge 审计；未知 id 返回 undefined', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '被复述的条目' })
    const reinforced = await store.reinforce(a.id, '{"content":"复述","similarity":0.95}')
    expect(reinforced?.confidence).toBeCloseTo(0.55, 5)
    expect(reinforced?.accessCount).toBe(1)
    const ops = await store.recentOps(10)
    expect(ops.some(op => op.op === 'write-merge' && op.targetId === a.id)).toBe(true)
    expect(await store.reinforce(asMemoryId('missing'), '{}')).toBeUndefined()
  })
})

describe('episodeTimeline (episode 情景独立时间线)', () => {
  const MINUTE = 60_000
  /** 基准时刻：2026-09-01 10:00 UTC。 */
  const base = Date.parse('2026-09-01T10:00:00Z')

  beforeEach(() => {
    // createdAt 由 store 内部 Date.now() 决定：用假时钟精确控制写入时刻。
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** 把系统时间拨到指定时刻再写入一条；sessionId 未传时为无会话来源（null）。 */
  async function writeAt(at: number, input: { content: string; kind?: 'episode' | 'fact'; sessionId?: string }): Promise<MemoryRecord> {
    vi.setSystemTime(at)
    return store.write({
      scope: 'user',
      kind: input.kind ?? 'episode',
      content: input.content,
      ...(input.sessionId === undefined ? {} : { sourceSessionId: input.sessionId }),
    })
  }

  it('日期范围只命中窗口内的 episode，其他 kind 不入时间线', async () => {
    const d1 = await writeAt(base, { content: '周一事件', sessionId: 's1' })
    await writeAt(base + 30 * MINUTE, { kind: 'fact', content: '周一事实' })
    const d2 = await writeAt(base + 24 * 60 * MINUTE, { content: '周二事件', sessionId: 's1' })
    const ranged = await store.episodeTimeline({ scopes: ['user'], since: base, until: base + 24 * 60 * MINUTE - 1 })
    expect(ranged.groups).toHaveLength(1)
    expect(ranged.groups[0]!.episodes.map(episode => episode.id)).toEqual([d1.id])
    // 不限范围时同会话条目归同组（跨天不拆），组内按时间升序。
    const all = await store.episodeTimeline({ scopes: ['user'] })
    expect(all.groups).toHaveLength(1)
    expect(all.groups[0]!.episodes.map(episode => episode.id)).toEqual([d1.id, d2.id])
    expect(all.groups[0]!.startedAt).toBe(base)
    expect(all.groups[0]!.endedAt).toBe(base + 24 * 60 * MINUTE)
  })

  it('按来源会话分组：组间新→旧，组内时间升序；无会话来源单独成组', async () => {
    await writeAt(base, { content: '早会记录', sessionId: 's-old' })
    await writeAt(base + 5 * MINUTE, { content: '早会后续', sessionId: 's-old' })
    await writeAt(base + 60 * MINUTE, { content: '下午的事', sessionId: 's-new' })
    await writeAt(base + 90 * MINUTE, { content: '显式保存无会话' })
    const result = await store.episodeTimeline({ scopes: ['user'] })
    // 组排序键是组内最早条目：无会话组(90m) > s-new(60m) > s-old(0m)。
    expect(result.groups.map(group => group.sessionId)).toEqual([null, 's-new', 's-old'])
    expect(result.groups[0]!.episodes.map(episode => episode.content)).toEqual(['显式保存无会话'])
    expect(result.groups[2]!.episodes.map(episode => episode.content)).toEqual(['早会记录', '早会后续'])
    expect(result.groups[2]!.startedAt).toBe(base)
    expect(result.groups[2]!.endedAt).toBe(base + 5 * MINUTE)
  })

  it('sessionId 过滤只返回该会话', async () => {
    await writeAt(base, { content: 'A 会话事件', sessionId: 's-a' })
    await writeAt(base + MINUTE, { content: 'B 会话事件', sessionId: 's-b' })
    const result = await store.episodeTimeline({ scopes: ['user'], sessionId: 's-a' })
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]!.sessionId).toBe('s-a')
    expect(result.groups[0]!.episodes.map(episode => episode.content)).toEqual(['A 会话事件'])
  })

  it('around 邻近扩展：默认 ±60 分钟窗口内 episode 升序，排除锚点与非 episode；锚点缺失 loud 失败', async () => {
    const anchor = await writeAt(base, { kind: 'fact', content: '锚点事实' })
    await writeAt(base - 30 * MINUTE, { content: '前 30 分钟' })
    await writeAt(base + 45 * MINUTE, { content: '后 45 分钟' })
    await writeAt(base + 90 * MINUTE, { content: '窗口外的情景' })
    const result = await store.episodeTimeline({ scopes: ['user'], around: asMemoryId(anchor.id) })
    expect(result.around!.anchor.id).toBe(anchor.id)
    expect(result.around!.neighbors.map(episode => episode.content)).toEqual(['前 30 分钟', '后 45 分钟'])
    expect(result.groups).toEqual([])
    await expect(store.episodeTimeline({ scopes: ['user'], around: asMemoryId('nope') })).rejects.toThrow(/不存在/)
  })

  it('proximityMs 自定义窗口；limit 截断邻居与条目数', async () => {
    const anchor = await writeAt(base, { content: '锚点情景' })
    await writeAt(base - 10 * MINUTE, { content: '前 10 分钟' })
    await writeAt(base + 20 * MINUTE, { content: '后 20 分钟' })
    const narrow = await store.episodeTimeline({ scopes: ['user'], around: asMemoryId(anchor.id), proximityMs: 15 * MINUTE })
    expect(narrow.around!.neighbors.map(episode => episode.content)).toEqual(['前 10 分钟'])
    const capped = await store.episodeTimeline({ scopes: ['user'], around: asMemoryId(anchor.id), limit: 1 })
    expect(capped.around!.neighbors).toHaveLength(1)
    // 组模式同样受 limit 约束（按条数截断，DESC 取最近的）。
    const limited = await store.episodeTimeline({ scopes: ['user'], limit: 1 })
    expect(limited.groups.flatMap(group => group.episodes)).toHaveLength(1)
    expect(limited.groups[0]!.episodes[0]!.content).toBe('后 20 分钟')
  })

  it('episode 时间线索引在新建库就位', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dir, 'user.db'))
    const indexes = (db.prepare('PRAGMA index_list(nodes)').all() as unknown as { name: string }[]).map(row => row.name)
    db.close()
    expect(indexes).toContain('nodes_kind_created')
    expect(indexes).toContain('nodes_session_created')
  })

  it('session_summaries 表在新建库与 v8 迁移后就位，schema_version 升到 15', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dir, 'user.db'))
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as { name: string }[])
      .map(row => row.name)
    const version = (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as unknown as { value: string }).value
    db.close()
    expect(tables).toContain('session_summaries')
    expect(tables).toContain('observations')
    expect(version).toBe('15')
    // v8 旧库（手工降版）重开时经 MIGRATIONS['8'] 建出摘要表，数据零搬运。
    const legacyPath = join(dir, 'legacy-v8.db')
    const legacy = await openEngramStore(legacyPath)
    await legacy.close()
    const raw = new DatabaseSync(legacyPath)
    raw.prepare("UPDATE meta SET value = '8' WHERE key = 'schema_version'").run()
    raw.prepare('DROP TABLE session_summaries').run()
    raw.close()
    const reopened = await openEngramStore(legacyPath)
    await reopened.close()
    const raw2 = new DatabaseSync(legacyPath)
    const tables2 = (raw2.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as { name: string }[])
      .map(row => row.name)
    raw2.close()
    expect(tables2).toContain('session_summaries')
  })

  it('会话摘要 upsert/读取；episodeTimeline 组头带出摘要，未生成的组缺省', async () => {
    await writeAt(base, { content: 's1 的事件', sessionId: 's1' })
    await writeAt(base + MINUTE, { content: 's2 的事件', sessionId: 's2' })
    // 未写入过：读取 undefined，组头不带 summary 键（exactOptionalPropertyTypes 不允许显式 undefined）。
    expect(await store.getSessionSummary('s1')).toBeUndefined()
    const before = await store.episodeTimeline({ scopes: ['user'] })
    expect('summary' in before.groups.find(group => group.sessionId === 's1')!).toBe(false)
    // 写入后：读取命中，组头带摘要。
    await store.setSessionSummary('s1', '为记忆宫殿补齐了会话摘要链路')
    expect(await store.getSessionSummary('s1')).toBe('为记忆宫殿补齐了会话摘要链路')
    const after = await store.episodeTimeline({ scopes: ['user'] })
    expect(after.groups.find(group => group.sessionId === 's1')?.summary).toBe('为记忆宫殿补齐了会话摘要链路')
    expect('summary' in after.groups.find(group => group.sessionId === 's2')!).toBe(false)
    // upsert 覆盖：同会话重跑生成新摘要时替换旧值（每会话只存一条）。
    await store.setSessionSummary('s1', '覆盖后的新摘要')
    expect(await store.getSessionSummary('s1')).toBe('覆盖后的新摘要')
    // 无会话来源的组永远没有摘要。
    await writeAt(base + 2 * MINUTE, { content: '显式保存无会话' })
    const mixed = await store.episodeTimeline({ scopes: ['user'] })
    expect('summary' in mixed.groups.find(group => group.sessionId === null)!).toBe(false)
  })

  it('purge 清空会话摘要', async () => {
    await store.setSessionSummary('s1', '会被 purge 清掉的摘要')
    await store.purge()
    expect(await store.getSessionSummary('s1')).toBeUndefined()
  })
})

describe('实体词典', () => {
  it('resolveEntities 新建并按归一化名/别名复用（大小写与空白不敏感）', async () => {
    const first = await store.resolveEntities([{ name: 'DeepSeek Harness', kind: 'project', aliases: ['DSH'] }])
    expect(first).toHaveLength(1)
    expect(first[0]!.name).toBe('DeepSeek Harness')
    expect(first[0]!.aliases).toEqual(['DSH'])
    // 归一化复用：不同大小写与多余空白命中同一条，不新建。
    const second = await store.resolveEntities([{ name: '  deepseek   harness ', kind: 'project' }])
    expect(second[0]!.id).toBe(first[0]!.id)
    // 别名命中同一条。
    const third = await store.resolveEntities([{ name: 'dsh', kind: 'project' }])
    expect(third[0]!.id).toBe(first[0]!.id)
    // 词典里确实只有一条（复用不产生新行）。
    const list = await store.listEntities({ limit: 10, offset: 0 })
    expect(list.total).toBe(1)
  })

  it('resolveEntities 清洗后空名 loud 失败；空提及列表直接返回', async () => {
    await expect(store.resolveEntities([{ name: '   ', kind: 'other' }])).rejects.toThrow(/实体名不能为空/)
    expect(await store.resolveEntities([])).toEqual([])
  })

  it('linkNodeEntities 幂等关联，entitiesOfNodes 批量反查', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: 'ken 负责 dsh-engram 插件' })
    const [ken, engram] = await store.resolveEntities([
      { name: 'ken', kind: 'person' },
      { name: 'dsh-engram', kind: 'project' },
    ])
    await store.linkNodeEntities(record.id, [ken!.id, engram!.id])
    // 重复关联不报错、不产生重复行。
    await store.linkNodeEntities(record.id, [ken!.id])
    const map = await store.entitiesOfNodes([record.id])
    const linked = map.get(record.id) ?? []
    expect(linked).toHaveLength(2)
    expect(linked.map(entity => entity.id).sort()).toEqual([ken!.id, engram!.id].sort())
  })

  it('listEntities kind/q 过滤，memoryCount 只数 active 记忆', async () => {
    const kept = await store.write({ scope: 'user', kind: 'fact', content: '活跃记忆' })
    const dropped = await store.write({ scope: 'user', kind: 'fact', content: '将被遗忘的记忆' })
    const [ken] = await store.resolveEntities([
      { name: 'ken', kind: 'person', aliases: ['阿肯'] },
      { name: 'postgres', kind: 'tool' },
    ])
    await store.linkNodeEntities(kept.id, [ken!.id])
    await store.linkNodeEntities(dropped.id, [ken!.id])
    await store.forget(dropped.id)
    // 全量：updated_at 倒序，关联计数只统计 active 记忆。
    const all = await store.listEntities({ limit: 10, offset: 0 })
    expect(all.total).toBe(2)
    const kenRow = all.items.find(item => item.entity.name === 'ken')!
    expect(kenRow.memoryCount).toBe(1)
    // kind 过滤。
    const people = await store.listEntities({ kind: 'person', limit: 10, offset: 0 })
    expect(people.total).toBe(1)
    expect(people.items[0]!.entity.name).toBe('ken')
    // q 命中别名（大小写不敏感子串）。
    const byAlias = await store.listEntities({ q: '阿肯', limit: 10, offset: 0 })
    expect(byAlias.total).toBe(1)
    expect(byAlias.items[0]!.entity.id).toBe(ken!.id)
  })

  it('entityDetail 返回实体与关联记忆（倒序、限量）；不存在返回 undefined', async () => {
    // 假时钟控制写入时刻：同毫秒写入时 created_at 相同，倒序无从区分。
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-01T10:00:00Z'))
    const first = await store.write({ scope: 'user', kind: 'fact', content: '第一条' })
    vi.setSystemTime(Date.parse('2026-09-01T10:05:00Z'))
    const second = await store.write({ scope: 'user', kind: 'fact', content: '第二条' })
    vi.useRealTimers()
    const [ken] = await store.resolveEntities([{ name: 'ken', kind: 'person' }])
    await store.linkNodeEntities(first.id, [ken!.id])
    await store.linkNodeEntities(second.id, [ken!.id])
    const detail = await store.entityDetail(ken!.id, 20)
    expect(detail?.entity.name).toBe('ken')
    expect(detail?.memories.map(record => record.content)).toEqual(['第二条', '第一条'])
    // memoryLimit 生效。
    expect((await store.entityDetail(ken!.id, 1))?.memories).toHaveLength(1)
    expect(await store.entityDetail('ent-missing' as never, 20)).toBeUndefined()
  })

  it('v9 旧库重开：迁移重建实体表且旧记忆完好', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '迁移前已有的记忆' })
    const path = join(dir, 'user.db')
    await store.close()
    // 模拟 v9 旧库：降版本号并删掉 v10 才有的两张表。
    const raw = new DatabaseSync(path)
    raw.prepare("UPDATE meta SET value = '9' WHERE key = 'schema_version'").run()
    raw.prepare('DROP TABLE node_entities').run()
    raw.prepare('DROP TABLE entities').run()
    raw.close()
    // 重开实例交还外层 store，由 afterEach 统一关闭。
    store = await openEngramStore(path)
    expect((await store.get(record.id))?.content).toBe('迁移前已有的记忆')
    const [ken] = await store.resolveEntities([{ name: 'ken', kind: 'person' }])
    expect(ken?.name).toBe('ken')
  })
})

describe('事实链（schema v11）', () => {
  it('writeFacts 批量写入与字段回读；replaces 软失效链回填旧事实', async () => {
    const [ken] = await store.resolveEntities([{ name: 'ken', kind: 'person' }])
    // 假时钟控制 validAt/invalidAt：事实的时间窗完全由写入与取代时刻决定。
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-01T10:00:00Z'))
    const [old, plain] = await store.writeFacts([
      { entityId: ken!.id, content: 'ken 用 vim 编辑' },
      { entityId: ken!.id, content: 'ken 在杭州工作' },
    ])
    vi.setSystemTime(Date.parse('2026-09-10T10:00:00Z'))
    const [next] = await store.writeFacts([{ entityId: ken!.id, content: 'ken 改用 VSCode', replaces: old!.id }])
    vi.useRealTimers()
    // 新事实接棒：validAt 取写入时刻；取代关系不回指（回指记录在被取代方）。
    expect(next!.validAt).toBe(Date.parse('2026-09-10T10:00:00Z'))
    expect(next!.invalidAt).toBeNull()
    expect(next!.replacedBy).toBeNull()
    // 默认视图只看生效事实：被取代的旧事实退场，旁观事实不受影响。
    const current = await store.factsOfEntity({ entityId: ken!.id, limit: 10, offset: 0 })
    expect(current.total).toBe(2)
    expect(current.items.map(fact => fact.content)).toEqual(['ken 改用 VSCode', 'ken 在杭州工作'])
    // 全链视图：旧事实软失效回填 invalidAt/replacedBy，内容保留。
    const full = await store.factsOfEntity({ entityId: ken!.id, includeInvalid: true, limit: 10, offset: 0 })
    expect(full.total).toBe(3)
    const superseded = full.items.find(fact => fact.id === old!.id)!
    expect(superseded.content).toBe('ken 用 vim 编辑')
    expect(superseded.invalidAt).toBe(Date.parse('2026-09-10T10:00:00Z'))
    expect(superseded.replacedBy).toBe(next!.id)
    expect(full.items.find(fact => fact.id === plain!.id)?.invalidAt).toBeNull()
  })

  it('replaces 指向不存在的事实时按无取代写入', async () => {
    const [ken] = await store.resolveEntities([{ name: 'ken', kind: 'person' }])
    const [fact] = await store.writeFacts([
      { entityId: ken!.id, content: '悬空取代的新事实', replaces: 'fact-missing' as never },
    ])
    expect(fact?.invalidAt).toBeNull()
    expect(fact?.replacedBy).toBeNull()
    const full = await store.factsOfEntity({ entityId: ken!.id, includeInvalid: true, limit: 10, offset: 0 })
    expect(full.total).toBe(1)
  })

  it('factsOfEntity asOf 时点过滤与 limit/offset 分页', async () => {
    const [ken] = await store.resolveEntities([{ name: 'ken', kind: 'person' }])
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-03-01T10:00:00Z'))
    const [a] = await store.writeFacts([{ entityId: ken!.id, content: '三月的事实' }])
    vi.setSystemTime(Date.parse('2026-06-01T10:00:00Z'))
    const [b] = await store.writeFacts([{ entityId: ken!.id, content: '六月的事实', replaces: a!.id }])
    vi.setSystemTime(Date.parse('2026-09-01T10:00:00Z'))
    const [c] = await store.writeFacts([{ entityId: ken!.id, content: '九月的事实', replaces: b!.id }])
    vi.useRealTimers()
    // 时点 3 月：只有 a 已生效（b 6 月才开始有效）。
    const march = await store.factsOfEntity({
      entityId: ken!.id, asOf: Date.parse('2026-03-15T00:00:00Z'), limit: 10, offset: 0,
    })
    expect(march.total).toBe(1)
    expect(march.items[0]!.id).toBe(a!.id)
    // 时点 7 月：a 已失效（失效时刻早于时点），b 生效。
    const july = await store.factsOfEntity({
      entityId: ken!.id, asOf: Date.parse('2026-07-01T00:00:00Z'), limit: 10, offset: 0,
    })
    expect(july.total).toBe(1)
    expect(july.items[0]!.id).toBe(b!.id)
    // 不传 asOf：只看当前生效事实（c）。
    const now = await store.factsOfEntity({ entityId: ken!.id, limit: 10, offset: 0 })
    expect(now.total).toBe(1)
    expect(now.items[0]!.id).toBe(c!.id)
    // 全链分页：valid_at 倒序 [c, b, a]，跳过最新 1 条取 2 条。
    const page = await store.factsOfEntity({ entityId: ken!.id, includeInvalid: true, limit: 2, offset: 1 })
    expect(page.total).toBe(3)
    expect(page.items.map(fact => fact.id)).toEqual([b!.id, a!.id])
  })

  it('v10 旧库重开：迁移重建 facts 表且旧数据完好', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '迁移前已有的记忆' })
    const path = join(dir, 'user.db')
    await store.close()
    // 模拟 v10 旧库：降版本号并删掉 v11 才有的 facts 表。
    const raw = new DatabaseSync(path)
    raw.prepare("UPDATE meta SET value = '10' WHERE key = 'schema_version'").run()
    raw.prepare('DROP TABLE facts').run()
    raw.close()
    // 重开实例交还外层 store，由 afterEach 统一关闭。
    store = await openEngramStore(path)
    expect((await store.get(record.id))?.content).toBe('迁移前已有的记忆')
    const [ken] = await store.resolveEntities([{ name: 'ken', kind: 'person' }])
    const [fact] = await store.writeFacts([{ entityId: ken!.id, content: '迁移后写入的事实' }])
    expect(fact?.content).toBe('迁移后写入的事实')
  })

  it('purge 连同事实表一起清空', async () => {
    const [ken] = await store.resolveEntities([{ name: 'ken', kind: 'person' }])
    await store.writeFacts([{ entityId: ken!.id, content: '将被清空的事实' }])
    await store.purge()
    const full = await store.factsOfEntity({ entityId: ken!.id, includeInvalid: true, limit: 10, offset: 0 })
    expect(full.total).toBe(0)
  })

  it('损坏 BLOB 行不炸检索，也不进向量池——审计 N10', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '正常的向量记忆', embedding: new Float32Array(384).fill(0.5) })
    // 造一个长度非 4 倍数的坏 BLOB（blobToVec 对它会抛 RangeError）。
    const stray = await store.write({ scope: 'user', kind: 'fact', content: '带着坏向量的记忆' })
    await store.close()
    const raw = new DatabaseSync(join(dir, 'user.db'))
    raw.prepare('UPDATE nodes SET embedding = ? WHERE id = ?').run(new Uint8Array(7), stray.id)
    raw.close()
    store = await openEngramStore(join(dir, 'user.db'))
    // 检索不抛错，且坏行不参与余弦（结果里正常行仍可命中）。
    const result = await store.search({ text: '向量记忆', scopes: ['user'], limit: 10 }, new Float32Array(384).fill(0.5))
    expect(result.hits.length).toBeGreaterThanOrEqual(1)
    // 维度多数派不受坏行干扰：384 依旧可写，387 依旧被拒。
    await store.write({ scope: 'user', kind: 'fact', content: '维度校验仍生效', embedding: new Float32Array(384).fill(0.1) })
    await expect(store.write({ scope: 'user', kind: 'fact', content: '异维仍拒', embedding: new Float32Array(387).fill(0.1) }))
      .rejects.toMatchObject({ code: 'EMBEDDER_DIMENSION_MISMATCH' })
  })

  it('attachEmbeddings 与其余写路径同闸：异维拒绝、贴入定维——审计 N9', async () => {
    // 空库首贴：512 合法定维（与首写定维同一规矩）。
    const first = await store.write({ scope: 'user', kind: 'fact', content: '导入前已有的记忆' })
    await store.attachEmbeddings([{ id: first.id, embedding: new Float32Array(512).fill(0.1) }])
    // 定维之后，异维贴入被拒——此前这里绕过 guardDimension，是换模型后混维入库的旁路。
    const second = await store.write({ scope: 'user', kind: 'fact', content: '另一条导入记忆' })
    await expect(store.attachEmbeddings([{ id: second.id, embedding: new Float32Array(384).fill(0.2) }]))
      .rejects.toMatchObject({ code: 'EMBEDDER_DIMENSION_MISMATCH' })
    // 同维写入照常（贴入后的维度画像与写路径一致）。
    await store.write({ scope: 'user', kind: 'fact', content: '同维写入不受影响', embedding: new Float32Array(512).fill(0.3) })
  })

  it('NaN 向量入库被拒（distill 聚类平均可产出）——审计 P3', async () => {
    const vector = new Float32Array(384).fill(0.3)
    vector[7] = Number.NaN
    await expect(store.write({ scope: 'user', kind: 'fact', content: '含 NaN 的向量', embedding: vector }))
      .rejects.toMatchObject({ code: 'EMBEDDER_INVALID_VECTOR' })
  })

  it('countOps / countOpsByDay / pruneOps：SQL 聚合口径与保留窗口——审计 N1', async () => {
    const now = Date.now()
    await store.write({ scope: 'user', kind: 'fact', content: '窗口内写入' })
    await store.audit('search-rewrite-request', 'user', 'q')
    const counts = await store.countOps(now - 60_000)
    expect(counts.write).toBeGreaterThanOrEqual(1)
    expect(counts['search-rewrite-request']).toBe(1)
    // 上界不采样先前的 now:audit 的行时间戳在其后产生,毫秒竞态会把行挤到窗外
    // (自审 P1:晚间挂过的日期边界抖动)。+60s 松弛一并覆盖天桶边界。
    const days = await store.countOpsByDay(now - 86_400_000, Date.now() + 60_000, ['write'])
    expect(days.reduce((sum, row) => sum + row.count, 0)).toBeGreaterThanOrEqual(1)
    // 老行被清、keepOps 里的状态行永久保留。
    await store.audit('ingest-done', 'session-1', 'k')
    const raw = new DatabaseSync(join(dir, 'user.db'))
    raw.prepare('UPDATE op_log SET at = ? WHERE op = ?').run(now - 91 * 86_400_000, 'write')
    raw.close()
    const pruned = await store.pruneOps(now - 90 * 86_400_000, ['ingest-done', 'ingest-pending'])
    expect(pruned).toBeGreaterThanOrEqual(1)
    const after = await store.countOps(0)
    expect(after.write).toBeUndefined()
    expect(after['ingest-done']).toBe(1)
    expect(after['search-rewrite-request']).toBe(1)
  })
})
