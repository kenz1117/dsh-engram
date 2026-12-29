/**
 * 焦点与键盘激活的零 React 小工具：对话框焦点陷阱（useDialogFocus）与 SVG 图的键盘操作共用。
 * 只依赖最小的 DOM 面，node 测试用假件直导。
 * @module @kenz1117/dsh-engram/client/ui/focus
 */

/** 可聚焦元素选择器：与原生 Tab 序一致；tabindex="-1" 只允许脚本聚焦，不进 Tab 序。 */
export const FOCUSABLE_SELECTOR = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'

/** 可聚焦元素的最小面：表单控件与按钮有 disabled；offsetParent 为 null 表示没画出来（display:none）。 */
export interface FocusableLike {
  readonly disabled?: boolean | undefined
  /** SVG 元素没有这个属性（undefined），按「画出来了」处理。 */
  readonly offsetParent?: unknown
  focus?(): void
}

/** 查询根的最小面：浏览器里是 HTMLElement，测试里是假件。 */
export interface FocusRootLike {
  querySelectorAll(selector: string): unknown
}

/** 候选里真正能聚焦的：丢掉 disabled 与没画出来的元素，保持文档顺序。 */
export function usableFocusables(root: FocusRootLike | null | undefined): FocusableLike[] {
  if (root === null || root === undefined) return []
  const nodes = root.querySelectorAll(FOCUSABLE_SELECTOR)
  if (nodes === null || nodes === undefined || typeof (nodes as Iterable<unknown>)[Symbol.iterator] !== 'function') return []
  const out: FocusableLike[] = []
  for (const node of nodes as Iterable<FocusableLike>) {
    if (node.disabled === true) continue
    if (node.offsetParent === null) continue
    out.push(node)
  }
  return out
}

/**
 * Tab 的落点：在列表里循环，走到头回到另一端。
 * active 不在列表里（焦点在对话框外壳上）时，正向去第一个、反向去最后一个；列表为空返回 null。
 */
export function nextTabTarget(nodes: readonly FocusableLike[], active: unknown, shift: boolean): FocusableLike | null {
  if (nodes.length === 0) return null
  const index = nodes.indexOf(active as FocusableLike)
  if (shift) return index <= 0 ? nodes[nodes.length - 1]! : nodes[index - 1]!
  return index === -1 || index === nodes.length - 1 ? nodes[0]! : nodes[index + 1]!
}

/** 回车 / 空格算「激活」：与原生 button 的键盘行为一致（SVG <g> 上要自己接）。 */
export function isActivationKey(key: string): boolean {
  return key === 'Enter' || key === ' ' || key === 'Spacebar'
}
