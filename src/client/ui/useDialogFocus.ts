/**
 * 对话框焦点管理 hook（B3 0.13.27）：打开移焦、Tab 在弹层内循环、焦点逃逸拉回、
 * Esc 关闭、关闭把焦点还给打开者。Dialog 与面板里的手写弹层（SystemView 的
 * 宫殿语言询问层、EngramPanel 的抽屉）共用。
 * @module @kenz1117/dsh-engram/client/ui/useDialogFocus
 */

import { useCallback, useEffect, useRef } from 'react'
import type { RefCallback, RefObject } from 'react'
import { nextTabTarget, usableFocusables } from './focus.ts'

/** 最近一次被鼠标 / 触屏按下的可聚焦元素：Safari 点击按钮不给它焦点，document.activeElement 停在 body，
 *  关闭弹层时就找不到「打开者」。按下时先记一笔，activeElement 不可用时拿它兜底。 */
let lastPointerTrigger: HTMLElement | null = null
let triggerMemoryArmed = false
function armTriggerMemory(): void {
  if (triggerMemoryArmed || typeof document === 'undefined') return
  triggerMemoryArmed = true
  document.addEventListener('pointerdown', event => {
    const target = event.target
    lastPointerTrigger = target instanceof Element
      ? target.closest<HTMLElement>('button, a, [href], [role="button"], input, select, textarea, [tabindex]')
      : null
  }, true)
}

export interface DialogFocusOptions {
  /** 打开后先把焦点放到它上面；缺省放弹层里第一个可聚焦元素，再没有就放弹层外壳本身。 */
  readonly initialFocus?: RefObject<HTMLElement | null> | null | undefined
  /** Esc 是否允许关闭：返回 false 时忽略 Esc（如编辑表单里有没保存的改动）；缺省允许。 */
  readonly escapeEnabled?: (() => boolean) | undefined
}

/** 返回的 ref 挂到 role="dialog" 的那个元素上；aria-modal / aria-label 由调用方自己写。 */
export function useDialogFocus(open: boolean, onClose: () => void, options?: DialogFocusOptions): RefCallback<HTMLElement> {
  armTriggerMemory()
  // open / onClose / options 每次渲染都可能换引用（调用方常传内联箭头函数）：全部走 ref，
  // 监听器与 effect 只读 ref.current，依赖数组不含它们，不会因换引用而重绑监听。
  const openRef = useRef(open)
  openRef.current = open
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const optionsRef = useRef(options)
  optionsRef.current = options
  const elementRef = useRef<HTMLElement | null>(null)
  const openerRef = useRef<Element | null>(null)
  /** 监听是否已挂上：activate / deactivate 幂等，重复调用不重复挂监听、不重复抢焦点。 */
  const activeRef = useRef(false)
  // Tab 循环：keydown 挂在弹层外壳上（不占 window）；落点 null（无可聚焦元素）时不拦截。
  const onKeyDown = useCallback((event: KeyboardEvent): void => {
    if (openRef.current === false) return
    if (event.key === 'Escape') {
      // 弹层里的下拉 / 选择器自己处理了 Esc（defaultPrevented）时不关；pending 由调用方在 onClose 里把关。
      if (event.defaultPrevented) return
      if (optionsRef.current?.escapeEnabled?.() === false) return
      // 已处理的 Esc 不再冒泡：宿主自己也可能监听 Esc（收起面板、清输入框），别被它二次响应。
      event.stopPropagation()
      closeRef.current()
      return
    }
    if (event.key !== 'Tab') return
    const element = elementRef.current
    if (element === null) return
    const target = nextTabTarget(usableFocusables(element), document.activeElement, event.shiftKey)
    if (target === null) return
    // 困在弹层内的 Tab 同样不冒泡，宿主的焦点热键不介入。
    event.preventDefault()
    event.stopPropagation()
    target.focus?.()
  }, [])

  // open 期间焦点落到弹层之外（点宿主侧栏、脚本聚焦都算逃逸）就拉回外壳。
  const onFocusIn = useCallback((event: FocusEvent): void => {
    if (openRef.current === false) return
    const element = elementRef.current
    if (element === null || element.contains(event.target as Node)) return
    element.focus()
  }, [])
  // 挂监听并移焦：外壳没有 tabindex 就设 -1，让外壳本身能接焦（逃逸拉回的落点）。
  // 没有 document（理论上的 node 导入）直接不动，不抛错。
  const activate = useCallback((element: HTMLElement): void => {
    if (activeRef.current || typeof document === 'undefined') return
    activeRef.current = true
    const active = document.activeElement
    // 打开者：优先当前焦点元素；焦点在 body 上（Safari 的鼠标点击、脚本触发的 click）退回最近按下的那个。
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : lastPointerTrigger
    if (!element.hasAttribute('tabindex')) element.tabIndex = -1
    // 聚焦顺序：initialFocus → 弹层里第一个可聚焦元素 → 外壳本身。
    const initial = optionsRef.current?.initialFocus?.current ?? null
    if (initial !== null) initial.focus()
    else {
      const first = usableFocusables(element)[0]
      if (first === undefined) element.focus()
      else first.focus?.()
    }
    element.addEventListener('keydown', onKeyDown)
    document.addEventListener('focusin', onFocusIn)
  }, [onKeyDown, onFocusIn])
  // 收掉全部监听，并把焦点还给打开者（opener 已卸载就不动作）。走到这里必然 document 存在。
  const deactivate = useCallback((): void => {
    if (activeRef.current === false) return
    activeRef.current = false
    elementRef.current?.removeEventListener('keydown', onKeyDown)
    document.removeEventListener('focusin', onFocusIn)
    const opener = openerRef.current
    openerRef.current = null
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
  }, [onKeyDown, onFocusIn])
  // 返回的 ref 回调：外壳挂上时移焦、卸下时收监听。身份稳定，不因重渲染反复 detach / attach。
  const surfaceRef = useCallback((element: HTMLElement | null): void => {
    deactivate() // 幂等：先按旧元素收监听，再换 elementRef
    elementRef.current = element
    if (element !== null && openRef.current) activate(element)
  }, [activate, deactivate])
  // open 翻转（或外壳晚于 effect 挂上）时对齐监听；依赖里没有 onClose，内联函数换引用不重绑。
  useEffect(() => {
    if (open === false) { deactivate(); return }
    const element = elementRef.current
    if (element !== null) activate(element) // ref 回调已激活过则幂等跳过
    return () => { deactivate() }
  }, [open, activate, deactivate])
  return surfaceRef
}
