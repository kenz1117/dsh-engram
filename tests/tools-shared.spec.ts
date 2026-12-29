import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngramStore } from '../src/store/interface.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import { createEngramTools } from '../src/tools/create.ts'
import type { EngramScope } from '../src/types.ts'

describe('engram_examine / engram_neighbors 按候选 id 找到所属分库', () => {
  let stores: Record<EngramScope, EngramStore>
  beforeEach(async () => {
    stores = {
      user: await openEngramStore(':memory:'),
      project: await openEngramStore(':memory:'),
      shared: await openEngramStore(':memory:'),
    }
  })
  afterEach(async () => {
    await Promise.all(Object.values(stores).map(store => store.close()))
  })

  function session(sharedExists = true) {
    const openStore = vi.fn(async (scope: EngramScope) => stores[scope])
    const resolveProjectStore = vi.fn(async () => stores.project)
    const definitions = createEngramTools({
      openStore, resolveProjectStore, sharedStoreExists: () => sharedExists,
      language: 'zh', embedder: Promise.resolve(undefined), call: undefined,
      routeOverride: undefined, queryRewrite: false, exportDir: '.',
    })
    const exec = { agent: { session: { id: 'test', header: { cwd: 'workspace' } } }, signal: new AbortController().signal } as unknown as ToolRunContext
    async function run(name: string, args: Record<string, unknown>) {
      const tool = definitions.find(def => def.name === name)!
      const result = await tool.execute(args, exec) as { text: string }
      return result.text
    }
    return { run, openStore, resolveProjectStore }
  }

  it('search 返回的 shared id 可以直接取回铭牌并沿同库走廊访问', async () => {
    const { run } = session()
    const seed = await stores.shared.write({ scope: 'shared', kind: 'fact', content: '共享锚点' })
    const next = await stores.shared.write({ scope: 'shared', kind: 'fact', content: '邻居记录' })
    await stores.shared.linkEdge(seed.id, next.id, 'related')
    expect(await run('engram_search', { query: '锚点' })).toContain(seed.id)
    expect(await run('engram_examine', { ids: [seed.id] })).toContain('共享锚点')
    const text = await run('engram_neighbors', { id: seed.id })
    expect(text).toContain('shared')
    expect(text).toContain(next.id)
    expect(text).toContain('邻居记录')
  })

  it('shared 的独立条目返回无邻居，不报起点不存在', async () => {
    const { run } = session()
    const seed = await stores.shared.write({ scope: 'shared', kind: 'fact', content: '独立记录' })
    expect(await run('engram_neighbors', { id: seed.id })).toContain('无邻居记忆')
  })

  it('混合 id 按输入顺序取回，重复、缺失和超出前 16 项的 id 不展示', async () => {
    const { run, resolveProjectStore } = session()
    const user = await stores.user.write({ scope: 'user', kind: 'fact', content: '私人记录' })
    const project = await stores.project.write({ scope: 'project', kind: 'fact', content: '项目记录' })
    const shared = await stores.shared.write({ scope: 'shared', kind: 'fact', content: '共享记录' })
    const extra = await stores.shared.write({ scope: 'shared', kind: 'fact', content: '截断记录' })
    const ids = [project.id, shared.id, 'missing', user.id, ...Array(12).fill(shared.id), extra.id]
    const text = await run('engram_examine', { ids })
    expect(text.match(/项目记录|共享记录|私人记录|截断记录/gu)).toEqual(['项目记录', '共享记录', '私人记录'])
    expect(resolveProjectStore).toHaveBeenCalledWith('workspace')
  })

  it('导入导致跨库 id 重复时，只展示优先命中的记录并在原库查邻居', async () => {
    const { run } = session()
    const seed = await stores.user.write({ scope: 'user', kind: 'fact', content: '原始条目' })
    const next = await stores.user.write({ scope: 'user', kind: 'fact', content: '原库邻居' })
    await stores.user.linkEdge(seed.id, next.id, 'related')
    for (const scope of ['project', 'shared'] as const) {
      await stores[scope].importData({ exportedAt: 1, records: [{ ...seed, scope, content: '重复条目' }], edges: [] })
    }
    const text = await run('engram_examine', { ids: [seed.id] })
    expect(text).toContain('原始条目')
    expect(text).not.toContain('重复条目')
    expect(await run('engram_neighbors', { id: seed.id })).toContain('原库邻居')
  })

  it('已有命中不再打开 shared，缺库时沿用未找到错误且不调用打开器', async () => {
    const entry = await stores.project.write({ scope: 'project', kind: 'fact', content: '项目记录' })
    const available = session()
    expect(await available.run('engram_examine', { ids: [entry.id] })).toContain('项目记录')
    expect(await available.run('engram_neighbors', { id: entry.id })).toContain('无邻居记忆')
    expect(available.openStore).not.toHaveBeenCalledWith('shared')
    const absent = session(false)
    await expect(absent.run('engram_examine', { ids: ['unknown'] })).rejects.toThrow(/找不到/)
    await expect(absent.run('engram_neighbors', { id: 'unknown' })).rejects.toThrow(/不存在/)
    expect(absent.openStore).not.toHaveBeenCalledWith('shared')
  })
})
