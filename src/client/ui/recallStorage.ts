/**
 * 召回页「最近查询」存取：零 React 小模块，读写 localStorage 里的字符串列表。
 * 读写姿势照 UiStorage.ts（命名空间 dsh-engram.ui.*，隐私模式抛错静默按空处理）；
 * UiStorage 的两个 hook 只支持枚举值，字符串列表在这里自己管。
 * @module @kenz1117/dsh-engram/client/ui/recallStorage
 */

/** 最小存储接口：测试用内存假件替换，浏览器缺省用 window.localStorage。 */
export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** localStorage key：与 UiStorage 同一命名空间（dsh-engram.ui.*）。 */
const STORAGE_KEY = 'dsh-engram.ui.recall.recent'

/** 最多保留条数：新查询插最前，超出裁掉最旧。 */
const MAX_RECENT = 8

/** 合法条目最少字符数：去空白后不足的查询没有召回价值，不入列。 */
const MIN_LENGTH = 2

/** 缺省存储：访问 localStorage 本身就可能抛错（隐私模式）；无 window（node 测试）按缺失处理。 */
function defaultStorage(): StorageLike | undefined {
  try { return window.localStorage } catch { return undefined }
}

/** 条目是否可用：字符串且去首尾空白后不少于 2 个字符。 */
function isUsable(entry: unknown): entry is string {
  if (typeof entry !== 'string') return false
  return entry.trim().length >= MIN_LENGTH
}

/** 大小写不敏感的比较键：去重与移除都以它为准。 */
function fold(entry: string): string {
  return entry.trim().toLowerCase()
}

/** 清洗读到的一批原始值：脏条目丢弃，重复保留最先出现的（越靠前 = 越近用过）。 */
function sanitize(entries: readonly unknown[]): string[] {
  const out: string[] = []
  for (const entry of entries) {
    if (!isUsable(entry)) continue
    const trimmed = entry.trim()
    if (out.some(kept => fold(kept) === fold(trimmed))) continue
    out.push(trimmed)
  }
  return out
}

/**
 * 读最近查询：缺省读 window.localStorage。非法 JSON、非数组、脏条目一律清洗成
 * 合法列表（只裁不修，清洗结果不回写）；存储抛错按空处理，绝不向上抛。
 */
export function loadRecentQueries(storage?: StorageLike): string[] {
  const store = storage ?? defaultStorage()
  if (store === undefined) return []
  let raw: string | null
  try { raw = store.getItem(STORAGE_KEY) } catch { return [] }
  if (raw === null || raw === '') return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  return sanitize(parsed)
}

/** 写回：存 JSON 字符串数组；写失败静默（最近列表不依赖写回成功）。 */
function saveRecent(entries: readonly string[], store: StorageLike | undefined): void {
  if (store === undefined) return
  try { store.setItem(STORAGE_KEY, JSON.stringify(entries)) } catch { /* 静默 */ }
}

/**
 * 记一次查询：去首尾空白后入列，空串与过短的不记；与已有条目相同（不分大小写）的
 * 先移除再放到最前；超过上限裁掉最旧。返回更新后的列表。
 */
export function pushRecentQuery(query: string, storage?: StorageLike): string[] {
  const store = storage ?? defaultStorage()
  const current = loadRecentQueries(storage)
  if (!isUsable(query)) return current
  const trimmed = query.trim()
  const rest = current.filter(kept => fold(kept) !== fold(trimmed))
  const next = [trimmed, ...rest].slice(0, MAX_RECENT)
  saveRecent(next, store)
  return next
}

/** 清空最近查询：移除 key 即可；存储抛错静默（读侧本来就把缺 key 当空）。 */
export function clearRecentQueries(storage?: StorageLike): void {
  const store = storage ?? defaultStorage()
  if (store === undefined) return
  try { store.removeItem(STORAGE_KEY) } catch { /* 静默 */ }
}
