/**
 * 回填脚本的嵌入器装载（issue #71）。
 *
 * 单独成模块是为了可测：入口 `scripts/backfill-embeddings.mjs` 一 import 就跑主流程
 * （解析参数、扫库、写库），单测没法只验证装载这一段。
 *
 * 0.13.17 发布包里这段有两处缺陷，回归测试在 `tests/backfill-embedder.spec.ts`：
 *  1. `createLocalEmbedder` 从未声明——`.mjs` 是严格模式，给未声明标识符赋值抛
 *     `ReferenceError`，而无参 `catch` 把它吞掉并替换成「lib/local.js 缺失」，
 *     排查方向被带偏（文件其实在包里）；
 *  2. `createLocalEmbedder` 返回的是 `EngramEmbedder` 对象 `{ model, embed, close }`
 *     （`src/embedder/interface.ts`），调用方却按函数用 → `embed is not a function`。
 *
 * 约定只有一条：装载器返回对象，本模块把它包成「批量取向量」的可调用形状。
 */

/**
 * 建本地嵌入器：随包 WASM 引擎 + q8 量化权重，与插件默认路径一致。
 * @param {{model: string, pooling: 'mean' | 'cls', cacheDir: string}} options 嵌入参数。
 * @param {(url: URL) => Promise<Record<string, unknown>>} [load] 模块装载器；缺省动态 import。
 *   单测注入点：验证形状适配与错误透传时不需要联网下载模型。
 * @returns {Promise<(texts: string[]) => Promise<Float32Array[]>>} 批量取向量。
 */
export async function createEmbedder(options, load = url => import(url)) {
  // 动态 import：--help 与参数错误不加载引擎运行时。
  // 0.13.11 引擎出树：装载器随包在 lib/local.js（插件入口的导出面是宿主契约，
  // 嵌入器不在其上）。引擎目录缺失/不完整时 createLocalEmbedder 抛
  // EMBEDDER_DOWNLOAD_FAILED（人话文案指引用户重装插件）；这里只补构建产物
  // 缺失（源码安装没跑 pnpm bundle）的情形。
  let createLocalEmbedder
  try {
    ({ createLocalEmbedder } = await load(new URL('../lib/local.js', import.meta.url)))
  } catch (cause) {
    // 保留 cause：0.13.17 的无参 catch 把任何导入期错误都显示成「文件缺失」。
    throw new Error(
      '嵌入器装载器 lib/local.js 加载失败——从源码安装请先运行 pnpm bundle，或直接重装插件（原始错误见 cause）',
      { cause },
    )
  }
  if (typeof createLocalEmbedder !== 'function') {
    throw new Error('lib/local.js 没有导出 createLocalEmbedder——脚本与发布包版本不匹配，请重装插件')
  }
  const created = await createLocalEmbedder(options.cacheDir, process.env.HF_ENDPOINT, {
    id: options.model,
    pooling: options.pooling,
    dtype: 'q8',
  })
  if (typeof created?.embed !== 'function') {
    throw new Error(
      `lib/local.js 的 createLocalEmbedder 返回值不含 embed()——脚本与发布包版本不匹配，请重装插件（收到 ${typeof created}）`,
    )
  }
  return texts => created.embed(texts)
}
