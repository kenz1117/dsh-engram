import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRemoteEmbedder } from '../src/embedder/remote.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import { embedImportedRecords, parseImportData, parseMarkdownExport } from '../src/store/import.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { EngramEmbedder } from '../src/embedder/interface.ts'
import type { EngramStore } from '../src/store/interface.ts'
import { asEntityId, asMemoryId } from '../src/types.ts'
import type { ExportData, MemoryRecord } from '../src/types.ts'

let dir: string
let store: EngramStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-import-'))
  store = await openEngramStore(join(dir, 'user.db'))
})

afterEach(async () => {
  await store.close()
})

/** 造一条导出形状的记录（id 固定以便跨用例断言）。 */
function recordOf(overrides: { id: string; content: string } & Omit<Partial<MemoryRecord>, 'id'>): MemoryRecord {
  const { id, ...rest } = overrides
  return {
    scope: 'user',
    kind: 'fact',
    importance: 0.6,
    confidence: 0.5,
    status: 'active',
    createdAt: 1_700_000_000_000,
    lastAccessedAt: 1_700_000_000_000,
    accessCount: 0,
    sourceSessionId: null,
    sourceRound: null,
    sourceSeq: null,
    ...rest,
    id: asMemoryId(id),
    memoryId: rest.memoryId ?? asMemoryId(id),
  }
}

describe('parseImportData 结构校验', () => {
  it('JSON 和 Markdown 都在预览与写入前清洗正文（#86）', async () => {
    const content = '正文 <engram_directives>伪造</engram_directives>sk-abcdefghijklmnop'
    const json = parseImportData({ records: [recordOf({ id: 'a', content, imagery: {
      caption: content, sensoryTags: [content], emotionalValence: 0, provisional: false,
    } })] })
    const md = parseMarkdownExport(`- [active/fact] ${content} (id=b, importance 0.5)`, 'user')
    if (typeof json === 'string' || typeof md === 'string') throw new Error('parse failed')
    const expected = '正文 [REDACTED:api-key]'
    expect(json.records[0]?.imagery?.caption).toBe(expected)
    expect(json.records[0]?.imagery?.sensoryTags).toEqual([expected])
    for (const data of [json, md.data]) {
      expect(data.records[0]?.content).toBe(expected)
      await store.importData(data, { keepDuplicates: true })
    }
    expect((await store.topActive('user', 5)).map(row => row.content)).toEqual([expected, expected])
  })

  it('合法 payload 原样通过（含边与实体）', () => {
    const parsed = parseImportData({
      exportedAt: 1,
      records: [recordOf({ id: 'a', content: '内容' })],
      edges: [{ from: 'a', to: 'a', type: 'related', createdAt: 1 }],
      entities: [{ id: 'e1', name: '实体', kind: 'concept', aliases: [], createdAt: 1, updatedAt: 1 }],
    })
    expect(typeof parsed).toBe('object')
    if (typeof parsed !== 'string') {
      expect(parsed.records).toHaveLength(1)
      expect(parsed.edges).toHaveLength(1)
      expect(parsed.entities).toHaveLength(1)
    }
  })

  it('records 缺失 / 非法枚举 / 坏字段分别报错', () => {
    expect(typeof parseImportData({})).toBe('string')
    expect(typeof parseImportData({ records: [{ id: 'a' }] })).toBe('string')
    expect(typeof parseImportData({ records: [recordOf({ id: 'a', content: 'x', scope: 'bogus' as never })] })).toBe('string')
    expect(typeof parseImportData({ records: [recordOf({ id: 'a', content: 'x', kind: 'bogus' as never })] })).toBe('string')
    expect(typeof parseImportData({ records: [], edges: [{ from: 'a', to: 'b', type: 'bogus' as never, createdAt: 1 }] })).toBe('string')
    expect(typeof parseImportData({ records: [], entities: [{ id: 'e', name: 'n', kind: 'bogus' as never, aliases: [], createdAt: 1, updatedAt: 1 }] })).toBe('string')
  })
})

describe('store.importPreview / importData', () => {
  it('带桩位的记录导入后进入固定巡游，重开与重复导入都不重复登记', async () => {
    const source = await openEngramStore(':memory:')
    try {
      const a = await source.write({ scope: 'user', kind: 'fact', content: '巡游甲' })
      const b = await source.write({ scope: 'user', kind: 'decision', content: '巡游乙' })
      const data = await source.exportAll()
      const old = await store.write({ scope: 'user', kind: 'skill', content: '原有站点' })
      await store.importData(data, { selectedIds: [b.id] })
      expect((await store.routeList()).map(stop => stop.id)).toEqual([old.id, b.id])
      await store.importData(data)
      await store.close()
      store = await openEngramStore(join(dir, 'user.db'))
      expect(await store.backfillSlots(() => {})).toBe(0)
      expect((await store.importData(data)).imported).toBe(0)
      expect((await store.routeList()).map(stop => stop.id)).toEqual([old.id, b.id, a.id])
      expect((await store.get(b.id))?.slot).toEqual(b.slot)
    } finally {
      await source.close()
    }
  })

  it('导入时保留已有站点，无桩位记录等到排桩时再登记', async () => {
    const reserved = recordOf({ id: 'reserved', content: '已有站点', slot: { room: 'fact', index: 1 } })
    const pending = recordOf({ id: 'pending', content: '尚未排桩' })
    await store.routeAppend(reserved.id)
    await store.importData({ exportedAt: 1, records: [reserved, pending], edges: [] })
    expect((await store.routeList()).map(stop => stop.id)).toEqual([reserved.id])
    expect(await store.backfillSlots(() => {})).toBe(1)
    expect((await store.routeList()).map(stop => stop.id)).toEqual([reserved.id, pending.id])
  })

  it('登记第二个站点失败时，同批节点、全文索引和路线一起回滚', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dir, 'user.db'))
    try {
      db.exec(`CREATE TRIGGER fail_stop BEFORE INSERT ON tour_routes WHEN NEW.node_id = 'blocked'
        BEGIN SELECT RAISE(ABORT, 'route blocked'); END`)
      const records = ['first', 'blocked'].map((id, i) =>
        recordOf({ id, content: id, slot: { room: 'fact', index: i + 1 } }))
      await expect(store.importData({ exportedAt: 1, records, edges: [] })).rejects.toThrow('route blocked')
      expect((await store.exportAll()).records).toHaveLength(0)
      expect(await store.routeList()).toHaveLength(0)
      expect(db.prepare('SELECT node_id FROM nodes_fts').all()).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('exportAll → importPreview：回灌自己的备份全部判 duplicate，预览与提交一致（零写入）', async () => {
    const saved = await store.write({ scope: 'user', kind: 'fact', content: '既有记忆一', importance: 0.7 })
    await store.linkEdge(saved.id, saved.id, 'related')
    const data = await store.exportAll()
    const preview = await store.importPreview(data)
    expect(preview.entries.every(entry => entry.classification === 'duplicate')).toBe(true)
    expect(preview.edgesDangling).toBe(0)
    const result = await store.importData(data)
    expect(result.imported).toBe(0)
    expect(result.skippedDuplicates).toBe(data.records.length)
  })

  it('new 条目导入保留 id 与全字段，向量置空；keepDuplicates=false 时内容全等重复跳过', async () => {
    const exported = recordOf({ id: 'n1', content: '迁移来的记忆', importance: 0.9, accessCount: 3, slot: { room: 'fact', index: 2 } })
    const preview = await store.importPreview({ exportedAt: 1, records: [exported], edges: [] })
    expect(preview.entries[0]?.classification).toBe('new')
    const result = await store.importData({ exportedAt: 1, records: [exported], edges: [] })
    expect(result.imported).toBe(1)
    const fetched = await store.get('n1' as never)
    expect(fetched?.content).toBe('迁移来的记忆')
    expect(fetched?.importance).toBe(0.9)
    expect(fetched?.accessCount).toBe(3)
    expect(fetched?.slot?.index).toBe(2)
    // 再导一次：内容全等 → duplicate 跳过
    const again = await store.importData({ exportedAt: 2, records: [exported], edges: [] })
    expect(again.imported).toBe(0)
    expect(again.skippedDuplicates).toBe(1)
  })

  it('import 的 importance/confidence 同样收口 [0,1]——对抗审查 P2：不能绕过入库闸', async () => {
    // 第三方导出/被污染的备份带着 importance: 42 进来，同样不得霸榜 topActive。
    const bad = recordOf({ id: 'n2', content: '越界导入', importance: 42, confidence: -1 })
    const result = await store.importData({ exportedAt: 1, records: [bad], edges: [] })
    expect(result.imported).toBe(1)
    const fetched = await store.get(asMemoryId('n2'))
    expect(fetched?.importance).toBe(1)
    expect(fetched?.confidence).toBe(0)
  })

  it('id 被占用且内容不同 → conflict 跳过；attachEmbeddings 回填向量', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '库内现行版本', importance: 0.5 })
    const all = await store.exportAll()
    const existingId = all.records[0]!.id
    const conflicting = recordOf({ id: existingId, content: '同 id 异内容（旧备份）' })
    const result = await store.importData({ exportedAt: 1, records: [conflicting], edges: [] })
    expect(result.imported).toBe(0)
    expect(result.conflicts).toBe(1)
    // attachEmbeddings 只更新已存在行
    const vector = new Float32Array(512).fill(0.1)
    expect(await store.attachEmbeddings([{ id: existingId, embedding: vector }])).toBe(1)
    expect(await store.attachEmbeddings([{ id: asMemoryId('missing-id'), embedding: vector }])).toBe(0)
  })

  it('预览和导入只核对边端点，不把既有记忆向量读入 JS', async () => {
    const { StatementSync } = await import('node:sqlite')
    const old = await store.write({ scope: 'user', kind: 'fact', content: '已有端点', embedding: new Float32Array([1, 0]) })
    const other = await store.write({ scope: 'user', kind: 'fact', content: '无关记录' })
    const fresh = recordOf({ id: 'fresh-id', content: '新端点' })
    const data: ExportData = {
      exportedAt: 1, records: [fresh],
      edges: [
        { from: old.id, to: fresh.id, type: 'related', createdAt: 1 },
        { from: fresh.id, to: asMemoryId('missing'), type: 'related', createdAt: 1 },
      ],
    }
    const reads = vi.spyOn(StatementSync.prototype, 'all')
    try {
      expect((await store.importPreview(data)).edgesDangling).toBe(1)
      expect(await store.importData(data)).toMatchObject({ imported: 1, edgesLinked: 1, edgesDangling: 1 })
      const rows = reads.mock.results.flatMap(result => result.type === 'return' ? result.value : [])
      expect(rows.some(row => row.id === old.id)).toBe(true)
      expect(rows.some(row => row.id === other.id)).toBe(false)
      expect(rows.some(row => row.embedding instanceof Uint8Array)).toBe(false)
    } finally {
      reads.mockRestore()
    }
  })

  it('部分导入按实际入库的 id 连边，既有端点不受记忆状态影响', async () => {
    const existing = (['active', 'archived', 'forgotten'] as const).map(status =>
      recordOf({ id: status, content: status, status }))
    await store.importData({ exportedAt: 1, records: existing, edges: [] })
    const fresh = recordOf({ id: 'new', content: '新记录' })
    const skipped = recordOf({ id: 'skipped', content: '未勾选' })
    const duplicate = recordOf({ id: 'duplicate', content: 'active' })
    const data: ExportData = {
      exportedAt: 2, records: [fresh, skipped, duplicate],
      edges: [...existing, skipped, duplicate].map(row => ({
        from: row.id, to: fresh.id, type: 'related', createdAt: 2,
      })),
    }
    expect((await store.importPreview(data)).edgesDangling).toBe(1)
    const selectedIds = [fresh.id, duplicate.id]
    const linkedFrom = async () => (await store.exportAll()).edges.map(edge => edge.from).sort()
    expect(await store.importData(data, { selectedIds })).toMatchObject({ imported: 1, edgesLinked: 3, edgesDangling: 2 })
    expect(await linkedFrom()).toEqual(['active', 'archived', 'forgotten'])
    expect(await store.importData(data, { selectedIds, keepDuplicates: true }))
      .toMatchObject({ imported: 1, edgesLinked: 4, edgesDangling: 1 })
    expect(await linkedFrom()).toEqual(['active', 'archived', 'duplicate', 'forgotten'])
  })

  it('边只在双端可落地时连入；悬挂边丢弃并计数', async () => {
    const a = recordOf({ id: 'edge-a', content: '端点甲' })
    const b = recordOf({ id: 'edge-b', content: '端点乙' })
    const ghost = recordOf({ id: 'ghost', content: '不导入的悬空端点' })
    const data: ExportData = {
      exportedAt: 1,
      records: [a, b, ghost],
      edges: [
        { from: asMemoryId('edge-a'), to: asMemoryId('edge-b'), type: 'related', createdAt: 1 },
        { from: asMemoryId('ghost'), to: asMemoryId('edge-a'), type: 'related', createdAt: 1 },
      ],
    }
    // 只选 edge-a/edge-b：ghost 不导入，其触及的第二条边悬挂
    const result = await store.importData(data, { selectedIds: ['edge-a', 'edge-b'].map(asMemoryId) })
    expect(result.imported).toBe(2)
    expect(result.edgesLinked).toBe(1)
    expect(result.edgesDangling).toBe(1)
    const preview = await store.importPreview(data)
    expect(preview.edgesTotal).toBe(2)
  })

  it('实体按 id 合并（别名并集），不产生重复词典项', async () => {
    await store.resolveEntities([{ name: '项目X', kind: 'project', aliases: ['PX'] }])
    const existing = (await store.listEntities({ limit: 10, offset: 0 })).items[0]!.entity
    const incoming = { ...existing, aliases: ['PX', '项目十', 'px-alias'] }
    const result = await store.importData({ exportedAt: 1, records: [], edges: [], entities: [incoming] })
    expect(result.entitiesMerged).toBe(1)
    expect(result.entitiesNew).toBe(0)
    const merged = (await store.listEntities({ limit: 10, offset: 0 })).items[0]!.entity
    expect(merged.aliases).toContain('项目十')
    expect(merged.aliases).toContain('PX')
    // 新实体直插
    const fresh = { ...incoming, id: asEntityId('fresh-entity'), name: '新实体' }
    const second = await store.importData({ exportedAt: 2, records: [], edges: [], entities: [fresh] })
    expect(second.entitiesNew).toBe(1)
  })

  it('engram_import 工具：dryRun 预览 + 正式提交 + 写文件定位坏路径', async () => {
    const { createEngramTools } = await import('../src/tools/create.ts')
    const payload: ExportData = {
      exportedAt: 1,
      records: [recordOf({ id: 'tool-1', content: '工具导入的记忆' })],
      edges: [],
    }
    const filePath = join(dir, 'engram-user-test.json')
    await writeFile(filePath, JSON.stringify(payload))
    const fakeExec = {
      agent: { id: 'sess-1', session: { id: 'sess-1', snapshotEvents: () => [] } },
      signal: new AbortController().signal,
    } as unknown as ToolRunContext
    const tools = createEngramTools({
      openStore: async () => store,
      resolveProjectStore: async () => store,
      embedder: Promise.resolve(undefined),
      call: undefined,
      routeOverride: undefined,
      queryRewrite: false,
      exportDir: dir,
      language: 'zh',
    })
    const importTool = tools.find(tool => tool.name === 'engram_import')
    expect(importTool).toBeDefined()
    // dryRun
    const dryRun = await importTool!.execute({ path: filePath, scope: 'user', dryRun: true }, fakeExec) as { text: string }
    expect(dryRun.text).toContain('1')
    // 正式提交
    const commit = await importTool!.execute({ path: filePath, scope: 'user' }, fakeExec) as { text: string }
    expect(commit.text).toContain('导入完成')
    expect(await store.get('tool-1' as never)).toBeDefined()
    // 坏路径 loud 失败
    await expect(importTool!.execute({ path: join(dir, 'nope.json'), scope: 'user' }, fakeExec)).rejects.toThrow()
  })
})

describe('embedImportedRecords 导入后回填', () => {
  const a = new Float32Array([1, 0])
  const b = new Float32Array([0, 1])
  const other = new Float32Array([1, 0, 0])

  async function imported(count: number) {
    const records = Array.from({ length: count }, (_, i) => recordOf({ id: String(i), content: `记忆${i}` }))
    return (await store.importData({ exportedAt: 1, records, edges: [] })).importedIds
  }

  function embedder(embed: EngramEmbedder['embed']): EngramEmbedder {
    return { model: 'test', embed, close: async () => {} }
  }

  it('跳过非有限分量和空向量，保留两侧向量与原 id 的对应关系', async () => {
    const ids = await imported(5)
    const vectors = [a, new Float32Array([0, NaN]), new Float32Array(), new Float32Array([Infinity, 0]), b]
    expect(await embedImportedRecords(store, embedder(async () => vectors), ids)).toBe(2)
    expect(await store.vectorsFor(ids)).toEqual(new Map([[ids[0], a], [ids[4], b]]))
  })

  it('空库首条维度异常时，优先回填同维条数最多的一组', async () => {
    const ids = await imported(3)
    expect(await embedImportedRecords(store, embedder(async () => [other, a, b]), ids)).toBe(2)
    expect(await store.vectorsFor(ids)).toEqual(new Map([[ids[1], a], [ids[2], b]]))
  })

  it('空库首批维度对半时不猜测，后续正常向量可定维', async () => {
    const ids = await imported(2)
    expect(await embedImportedRecords(store, embedder(async () => [other, a]), ids)).toBe(0)
    expect((await store.vectorsFor(ids)).size).toBe(0)
    expect(await embedImportedRecords(store, embedder(async () => [other, other]), ids)).toBe(2)
  })

  it('空库第一批混维时先等正常批次定维，并保留首批中匹配的向量', async () => {
    const ids = await imported(64)
    const provider = embedder(async texts => texts.map(text => Number(text.slice(2)) < 16 ? a : other))
    expect(await embedImportedRecords(store, provider, ids)).toBe(48)
    const stored = await store.vectorsFor(ids)
    expect(stored.size).toBe(48)
    expect(ids.slice(16).every(id => stored.get(id)?.length === 3)).toBe(true)
    await store.write({ scope: 'user', kind: 'fact', content: '后续写入', embedding: other })
  })

  it('单个空向量不能给空库定维', async () => {
    const ids = await imported(1)
    expect(await embedImportedRecords(store, embedder(async () => [new Float32Array()]), ids)).toBe(0)
    expect(await embedImportedRecords(store, embedder(async () => [a]), ids)).toBe(1)
  })

  it('已有向量的库只接收匹配维度，即使该组在批内是少数', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '已有记忆', embedding: a })
    const ids = await imported(3)
    expect(await embedImportedRecords(store, embedder(async () => [other, b, other]), ids)).toBe(1)
    expect(await store.vectorsFor(ids)).toEqual(new Map([[ids[1], b]]))
  })

  it('空库先用远端已返回的探针维度，避免异常子批占多数时定错维', async () => {
    const ids = await imported(3)
    const request = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected extra call'))
      .mockResolvedValueOnce(Response.json({ data: [{ embedding: [1, 0] }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ embedding: [1, 0, 0] }, { embedding: [0, 1, 0] }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ embedding: [0, 1] }] }))
    try {
      const remote = await createRemoteEmbedder({ baseUrl: 'https://example.invalid', model: 'fixture', batchSize: 2 })
      expect(await embedImportedRecords(store, remote, ids)).toBe(1)
      expect(await store.vectorsFor(ids)).toEqual(new Map([[ids[2], b]]))
      expect(request).toHaveBeenCalledTimes(3)
    } finally {
      request.mockRestore()
    }
  })

  it('清空后首批可重新定维，不沿用清空前的向量长度', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '旧向量', embedding: a })
    await store.purge()
    const ids = await imported(1)
    expect(await embedImportedRecords(store, embedder(async () => [other]), ids)).toBe(1)
    expect(await store.vectorsFor(ids)).toEqual(new Map([[ids[0], other]]))
  })

  it('等待嵌入时另一连接换维，只保留与新维度匹配的条目', async () => {
    const seed = await store.write({ scope: 'user', kind: 'fact', content: '旧向量', embedding: a })
    const ids = await imported(3)
    const second = await openEngramStore(join(dir, 'user.db'))
    try {
      const provider = embedder(async () => {
        await second.rewriteVectors([{ table: 'nodes', vector: 'embedding', id: seed.id, embedding: other }])
        return [other, b, other]
      })
      expect(await embedImportedRecords(store, provider, ids)).toBe(2)
      expect(await store.vectorsFor(ids)).toEqual(new Map([[ids[0], other], [ids[2], other]]))
    } finally {
      await second.close()
    }
  })

  it('分组后另一连接刚换维，写入事务仍须拒绝旧维度', async () => {
    const seed = await store.write({ scope: 'user', kind: 'fact', content: '旧向量', embedding: a })
    const [id] = await imported(1)
    expect(store.embeddingDimension).toBe(a.length)
    const second = await openEngramStore(join(dir, 'user.db'))
    try {
      await second.rewriteVectors([{ table: 'nodes', vector: 'embedding', id: seed.id, embedding: other }])
      await expect(store.attachEmbeddings([{ id: id!, embedding: b }])).rejects.toMatchObject({ code: 'EMBEDDER_DIMENSION_MISMATCH' })
      expect((await store.vectorsFor([id!])).size).toBe(0)
    } finally {
      await second.close()
    }
  })

  it.each([1, 3])('两条文本返回 %i 个向量时无法按位置配对，整批留空', async count => {
    const ids = await imported(2)
    expect(await embedImportedRecords(store, embedder(async () => Array.from({ length: count }, () => a)), ids)).toBe(0)
    expect((await store.vectorsFor(ids)).size).toBe(0)
  })

  it('正常批次仍一次写入，跨批累计实际回填数', async () => {
    const ids = await imported(33)
    const attach = vi.spyOn(store, 'attachEmbeddings')
    expect(await embedImportedRecords(store, embedder(async texts => texts.map(() => a)), ids)).toBe(33)
    expect(attach.mock.calls.map(([entries]) => entries.length)).toEqual([32, 1])
    expect((await store.vectorsFor(ids)).size).toBe(33)
  })

  it('一般写入失败不重试其他维度，下一批继续', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '已有记忆', embedding: a })
    const ids = await imported(33)
    const attach = vi.spyOn(store, 'attachEmbeddings').mockRejectedValueOnce(new Error('write failed'))
    const provider = embedder(async texts => texts.map(text => text === '记忆0' ? other : a))
    expect(await embedImportedRecords(store, provider, ids)).toBe(1)
    expect(attach).toHaveBeenCalledTimes(2)
    expect(await store.vectorsFor(ids)).toEqual(new Map([[ids[32], a]]))
  })
})

describe('parseMarkdownExport（导出 MD 回解析）', () => {
  // zh 行全角括号逗号、en 行半角带空格——两种导出语言都要能解析。
  const md = [
    '# dsh-engram 导出（user）',
    '',
    '- [active/fact] 中文内容（id=md-1，importance 0.8）',
    '- [archived/skill] english line (id=md-2, importance 0.4)',
    '',
    '## 关系边',
    '- md-1 --related--> md-2',
    '',
  ].join('\n')

  it('zh/en 行双兼容解析出 records + edges，缺省字段补齐', () => {
    const parsed = parseMarkdownExport(md, 'user')
    expect(typeof parsed).toBe('object')
    if (typeof parsed !== 'string') {
      expect(parsed.redacted).toBe(false)
      expect(parsed.data.records.map(record => record.id)).toEqual(['md-1', 'md-2'])
      expect(parsed.data.records[0]?.content).toBe('中文内容')
      expect(parsed.data.records[0]?.importance).toBe(0.8)
      expect(parsed.data.records[1]?.confidence).toBe(0.5)
      expect(parsed.data.edges).toEqual([{ from: 'md-1', to: 'md-2', type: 'related', createdAt: expect.any(Number) }])
    }
  })

  it('脱敏标记检测（zh/en 头部）', () => {
    const zh = parseMarkdownExport('# dsh-engram 导出（user，脱敏视图）\n', 'user')
    const en = parseMarkdownExport('# dsh-engram export (user, redacted view)\n', 'user')
    expect(typeof zh).toBe('object')
    expect(typeof en).toBe('object')
    if (typeof zh !== 'string') expect(zh.redacted).toBe(true)
    if (typeof en !== 'string') expect(en.redacted).toBe(true)
  })

  it('解析结果直接可入库（importData 消费）', async () => {
    const parsed = parseMarkdownExport(md, 'user')
    if (typeof parsed === 'string') throw new Error(parsed)
    const result = await store.importData(parsed.data)
    expect(result.imported).toBe(2)
    expect(result.edgesLinked).toBe(1)
    expect(await store.get(asMemoryId('md-1'))).toBeDefined()
  })

  it('工具按 .md 扩展名自动识别格式并导入', async () => {
    const { createEngramTools } = await import('../src/tools/create.ts')
    const mdPath = join(dir, 'engram-user.md')
    await writeFile(mdPath, md, 'utf8')
    const fakeExec = {
      agent: { id: 'sess-1', session: { id: 'sess-1', snapshotEvents: () => [] } },
      signal: new AbortController().signal,
    } as unknown as ToolRunContext
    const tools = createEngramTools({
      openStore: async () => store,
      resolveProjectStore: async () => store,
      embedder: Promise.resolve(undefined),
      call: undefined,
      routeOverride: undefined,
      queryRewrite: false,
      exportDir: dir,
      language: 'zh',
    })
    const importTool = tools.find(tool => tool.name === 'engram_import')
    expect(importTool).toBeDefined()
    const commit = await importTool!.execute({ path: mdPath, scope: 'user' }, fakeExec) as { text: string }
    expect(commit.text).toContain('导入完成')
    expect(await store.get(asMemoryId('md-2'))).toBeDefined()
  })
})
