import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { EngramEmbedder } from '../src/embedder/interface.ts'

/**
 * 回填脚本装载器的回归测试（issue #71）。
 *
 * 0.13.17 发布包里 `scripts/backfill-embeddings.mjs` 的装载段有两处缺陷，脚本在
 * 发布包中根本跑不起来，而报错文案指向「lib/local.js 缺失」（文件其实在包里）：
 *  1. `createLocalEmbedder` 从未声明 → 严格模式抛 ReferenceError，被无参 catch 吞掉；
 *  2. 装载器返回 `{ model, embed, close }` 对象，脚本按函数调用 → `embed is not a function`。
 *
 * 装载段已抽到 `scripts/backfill-embedder.mjs`（入口脚本一 import 就跑主流程，不可测）。
 * 这里用注入的假装载器验证行为，不联网、不下载模型。
 */

type Loader = (url: URL) => Promise<Record<string, unknown>>
type BatchEmbed = (texts: string[]) => Promise<Float32Array[]>
type CreateEmbedder = (
  options: { model: string, pooling: 'mean' | 'cls', cacheDir: string },
  load?: Loader,
) => Promise<BatchEmbed>

const OPTIONS = { model: 'Xenova/bge-small-zh-v1.5', pooling: 'mean' as const, cacheDir: '/tmp/engram-backfill-models' }

/** 动态 import（非字面量说明符）：scripts/*.mjs 不在 tsconfig 的检查范围，没有类型声明。 */
async function loadCreateEmbedder(): Promise<CreateEmbedder> {
  const url = new URL('../scripts/backfill-embedder.mjs', import.meta.url).href
  const mod = await import(url) as { createEmbedder: CreateEmbedder }
  return mod.createEmbedder
}

/**
 * 假嵌入器：形状取自真实契约 `EngramEmbedder`——契约改了这里编译不过，
 * 假件不会悄悄与真实返回形状脱钩。
 */
function fakeEmbedder(dim: number): EngramEmbedder & { calls: string[][] } {
  const calls: string[][] = []
  return {
    model: 'fake-model',
    calls,
    async embed(texts) {
      calls.push([...texts])
      return texts.map(() => new Float32Array(dim))
    },
    async close() {},
  }
}

describe('backfill 装载器 createEmbedder', () => {
  it('把 { model, embed, close } 包成可调用的批量取向量函数（回归 embed is not a function）', async () => {
    const createEmbedder = await loadCreateEmbedder()
    const embedder = fakeEmbedder(4)
    let seenUrl = ''
    let seenArgs: unknown[] = []
    const embed = await createEmbedder(OPTIONS, async (url) => {
      seenUrl = url.href
      return {
        createLocalEmbedder: async (...args: unknown[]) => {
          seenArgs = args
          return embedder
        },
      }
    })
    // 回归 1：未声明标识符时这里会抛 ReferenceError（被 catch 伪装成「文件缺失」）。
    expect(typeof embed).toBe('function')
    const vectors = await embed(['甲', '乙'])
    expect(vectors).toHaveLength(2)
    expect(vectors[0]!.length).toBe(4)
    expect(embedder.calls).toEqual([['甲', '乙']])
    // 装载目标与参数原样透传：随包 lib/local.js，缓存目录 / 端点 / 模型规格。
    expect(seenUrl).toMatch(/lib\/local\.js$/)
    expect(seenArgs[0]).toBe(OPTIONS.cacheDir)
    expect(seenArgs[1]).toBe(process.env.HF_ENDPOINT)
    expect(seenArgs[2]).toEqual({ id: OPTIONS.model, pooling: 'mean', dtype: 'q8' })
  })

  it('导入期错误保留 cause，不再一律显示成「文件缺失」', async () => {
    const createEmbedder = await loadCreateEmbedder()
    const boom = new Error('import blew up')
    const error = await createEmbedder(OPTIONS, async () => { throw boom }).then(() => undefined, (reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('lib/local.js')
    expect((error as Error).cause).toBe(boom)
  })

  it('模块没有导出 createLocalEmbedder 时给出明确报错', async () => {
    const createEmbedder = await loadCreateEmbedder()
    await expect(createEmbedder(OPTIONS, async () => ({}))).rejects.toThrow(/没有导出 createLocalEmbedder/)
  })

  it('装载器返回值不含 embed() 时给出明确报错（约定只有对象形状一条）', async () => {
    const createEmbedder = await loadCreateEmbedder()
    await expect(createEmbedder(OPTIONS, async () => ({ createLocalEmbedder: async () => ({ model: 'x' }) })))
      .rejects.toThrow(/embed\(\)/)
    // 裸函数也不接受：单一约定，避免脚本与装载器各按各的形状走。
    await expect(createEmbedder(OPTIONS, async () => ({ createLocalEmbedder: async () => (() => []) })))
      .rejects.toThrow(/embed\(\)/)
  })
})

const packagedLoader = join(import.meta.dirname, '..', 'lib', 'local.js')

describe.runIf(existsSync(packagedLoader))('打包产物 lib/local.js', () => {
  it('确实导出 createLocalEmbedder（0.13.17 的报错文案说它「缺失」，实际存在）', async () => {
    const mod = await import(pathToFileURL(packagedLoader).href) as { createLocalEmbedder?: unknown }
    expect(typeof mod.createLocalEmbedder).toBe('function')
  })
})
