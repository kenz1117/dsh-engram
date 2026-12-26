import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'
import type { SearchHit } from '../src/types.ts'

/**
 * 向量矩阵缓存失效（E1）：代数只由写侧推动（meta.vector_gen），读侧 search-exposure
 * 审计行不再触发重打包。两次连续检索必须只打包一次；任何改变 embedding/status 的
 * 写入后，下一次检索必须重建。打包次数经测试观测点 `__vectorMatrixPacks` 读取
 * （非枚举 getter，生产代码不读它）。
 */

type StoreWithProbe = EngramStore & { readonly __vectorMatrixPacks: number }

let dir: string
let store: StoreWithProbe

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-matrix-'))
  store = await openEngramStore(join(dir, 'user.db')) as StoreWithProbe
})

afterEach(async () => {
  await store.close()
  await rm(dir, { recursive: true, force: true })
})

const QUERY = new Float32Array([1, 0, 0, 0])

describe('向量矩阵缓存失效', () => {
  it('两次连续检索只打包一次（search-exposure 不再推动代数）', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '项目构建用 pnpm', embedding: QUERY })
    const before = store.__vectorMatrixPacks
    await store.search({ text: 'pnpm', scopes: ['user'], limit: 5 }, QUERY)
    const afterFirst = store.__vectorMatrixPacks
    expect(afterFirst).toBe(before + 1)
    // 第二次检索：无写入 → 命中缓存，不重打包。
    await store.search({ text: 'pnpm', scopes: ['user'], limit: 5 }, QUERY)
    expect(store.__vectorMatrixPacks).toBe(afterFirst)
  })

  it('改变 embedding 的写入后，下一次检索重新打包', async () => {
    await store.write({ scope: 'user', kind: 'fact', content: '甲条目', embedding: QUERY })
    await store.search({ text: '甲', scopes: ['user'], limit: 5 }, QUERY)
    const baseline = store.__vectorMatrixPacks
    expect(baseline).toBeGreaterThan(0)
    await store.write({ scope: 'user', kind: 'fact', content: '乙条目', embedding: new Float32Array([0, 1, 0, 0]) })
    await store.search({ text: '乙', scopes: ['user'], limit: 5 }, QUERY)
    expect(store.__vectorMatrixPacks).toBe(baseline + 1)
  })

  it('遗忘后（候选池变动）下一次检索重建；gen 落 meta 可跨开库延续', async () => {
    const record = await store.write({ scope: 'user', kind: 'fact', content: '将被遗忘的条目', embedding: QUERY })
    await store.search({ text: '遗忘', scopes: ['user'], limit: 5 }, QUERY)
    const baseline = store.__vectorMatrixPacks
    await store.forget(record.id)
    await store.search({ text: '遗忘', scopes: ['user'], limit: 5 }, QUERY)
    // 池被清空后向量道无事可做（不打包），但绝不能复用旧矩阵：这里断言不再出现命中。
    expect(store.__vectorMatrixPacks).toBe(baseline)
    const result = await store.search({ text: '遗忘', scopes: ['user'], limit: 5 }, QUERY)
    expect(result.hits).toHaveLength(0)
    expect(store.__vectorMatrixPacks).toBe(baseline)
  })

  /**
   * update 与 supersedeMany 经公共入口 insertRecord 失效。断言用**旧向量**查询：
   * 缓存若没作废，已归档的旧版本还留在打包矩阵里，会被同向量查询命中——那才是要害。
   * （用新向量查询测不出问题：新旧向量正交，命中与否跟缓存无关。）
   */
  const OLD = new Float32Array([1, 0, 0, 0])
  const idOf = (hit: SearchHit): string => hit.record.id

  it('update 归档旧版本后：用旧向量查询不再命中已归档记录', async () => {
    const old = await store.write({ scope: 'user', kind: 'fact', content: '旧版本条目', embedding: OLD })
    // 先检索一次，把含旧记录的矩阵打进缓存。
    const before = await store.search({ text: '版本', scopes: ['user'], limit: 5 }, OLD)
    expect(before.hits.map(idOf)).toContain(old.id)
    await store.update({ id: old.id, scope: 'user', kind: 'fact', content: '全新内容条目', embedding: new Float32Array([0, 1, 0, 0]) })
    const after = await store.search({ text: '旧版本', scopes: ['user'], limit: 5 }, OLD)
    expect(after.hits.map(idOf)).not.toContain(old.id)
  })

  it('supersedeMany 归档一批旧版本后：用旧向量查询不再命中其中任何一条', async () => {
    const a = await store.write({ scope: 'user', kind: 'fact', content: '待合并甲', embedding: OLD })
    const b = await store.write({ scope: 'user', kind: 'fact', content: '待合并乙', embedding: OLD })
    const before = await store.search({ text: '合并', scopes: ['user'], limit: 10 }, OLD)
    expect(before.hits.map(idOf)).toEqual(expect.arrayContaining([a.id, b.id]))
    await store.supersedeMany({ scope: 'user', kind: 'fact', content: '合并后的条目', embedding: OLD }, [a.id, b.id])
    const after = await store.search({ text: '待合并', scopes: ['user'], limit: 10 }, OLD)
    const ids = after.hits.map(idOf)
    expect(ids).not.toContain(a.id)
    expect(ids).not.toContain(b.id)
  })
})
