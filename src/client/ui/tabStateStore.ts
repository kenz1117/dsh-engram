/**
 * 页签级会话状态仓（零 React）：切页签 / 切工作面会卸载子树（ViewErrorBoundary 的 key 含页签），
 * 组件里的 useState 随之清零——「切去系统页再回来，翻到的页没了」。
 * 值放进模块级 Map：同一会话内切回来还在；不写 localStorage（重启后从头开始是合理的）。
 * 词典草稿早就是同样做法（SystemView 的 dictionaryDraftCache），这里给出通用件。
 * @module @kenz1117/dsh-engram/client/ui/tabStateStore
 */

/** 会话仓：键 → 值。模块级单例，面板整个生命周期内有效。 */
const store = new Map<string, unknown>()

/** 读值；没存过（或存的是 undefined）返回 initial() 的结果。initial 只在缺值时求值。 */
export function readTabState<T>(key: string, initial: () => T): T {
  if (store.has(key)) {
    const held = store.get(key)
    if (held !== undefined) return held as T
  }
  return initial()
}

/** 写值：同时进仓，下次组件重新挂载时 readTabState 能读回。 */
export function writeTabState<T>(key: string, value: T): void {
  store.set(key, value)
}

/** 丢一个键（换库时清掉跨库无意义的状态）。 */
export function dropTabState(key: string): void {
  store.delete(key)
}

/** 丢掉一个前缀下的全部键（如 'records.'），返回丢掉的个数。 */
export function dropTabStateByPrefix(prefix: string): number {
  let dropped = 0
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) { store.delete(key); dropped += 1 }
  }
  return dropped
}

/** 清空整个会话仓（只给测试用；生产路径没有「全部重来」的需求）。 */
export function resetTabStateStore(): void {
  store.clear()
}
