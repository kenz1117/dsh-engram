/**
 * 轻量 Toast：右上角叠层通知，默认 3 秒自动消失；hover / 键盘聚焦时暂停倒计时，
 * 移开再按剩余时长继续。最多同时可见 5 条，超出丢弃最旧的。
 * 4 种语义：info / success / error / warning（图标与配色由样式表决定，文案一律走调用方传入的字符串）。
 * confirm 不归本 hook 管——面板里的破坏性操作统一走 ConfirmButton 的两段式确认，
 * 不再弹浏览器原生对话框（原生对话框会脱离面板样式，也读不到词典）。
 * @module @kenz1117/dsh-engram/client/Toast
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import styles from './panel.module.css'

/** Toast 语义类型。 */
export type ToastKind = 'info' | 'success' | 'error' | 'warning' | 'reset'

/** 单条 Toast。 */
interface ToastItem {
  readonly id: number
  readonly kind: ToastKind
  readonly message: string
  readonly duration: number
}

/** Toast 的无障碍名（region 名与关闭按钮名）：调用方从词典取，组件不再写死英文。 */
export interface ToastLabels {
  readonly region: string
  readonly dismiss: string
}

const DEFAULT_DURATION: Record<ToastKind, number> = {
  info: 3000,
  success: 3000,
  warning: 5000,
  error: 5000,
  // «Сброс» — не ошибка и не удача: событие, которое случилось без участия человека
  // (истекло окно, предохранитель встал обратно). Держим на экране столько же,
  // сколько предупреждение, но цветом ниже по громкости.
  reset: 5000,
}

/** 顺序自增 id 源（避免 useEffect 依赖 Date.now）。 */
let toastIdCursor = 0

/** 同屏最多可见的条数：更早的让位（连发批量结果时不至于糊满右上角）。 */
const MAX_VISIBLE = 5

/**
 * 把 toasts 数组渲染为右上角浮层。每帧返回新 ReactElement，调用方挂在面板根节点末尾。
 * 悬停/聚焦暂停倒计时：进入即停表，离开按剩余时长续表（pause/resume 由 useToast 提供）。
 */
function ToastViewport({ items, onDismiss, onPause, onResume, labels }: {
  readonly items: readonly ToastItem[]
  readonly onDismiss: (id: number) => void
  readonly onPause: (id: number) => void
  readonly onResume: (id: number) => void
  readonly labels: ToastLabels
}): React.ReactElement {
  return (
    <div className={styles.toastViewport} role="region" aria-live="polite" aria-label={labels.region}>
      {items.map(toast => {
        const kindClass = toast.kind === 'success' ? styles.toastSuccess
          : toast.kind === 'error' ? styles.toastError
          : toast.kind === 'warning' ? styles.toastWarning
          : toast.kind === 'reset' ? styles.toastReset
          : styles.toastInfo
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions: 悬停暂停是 toast 的通行行为；这里没有「操作」，键盘用户由关闭按钮的聚焦暂停覆盖
          <div key={toast.id}
            className={`${styles.toast} ${kindClass}`}
            role={toast.kind === 'error' || toast.kind === 'warning' ? 'alert' : 'status'}
            onMouseEnter={() => { onPause(toast.id) }} onMouseLeave={() => { onResume(toast.id) }}>
            <span className={styles.toastBody}>{toast.message}</span>
            <button type="button" className={styles.toastDismiss} aria-label={labels.dismiss}
              onFocus={() => { onPause(toast.id) }} onBlur={() => { onResume(toast.id) }}
              onClick={() => { onDismiss(toast.id) }}>×</button>
          </div>
        )
      })}
    </div>
  )
}

/** Toast hook 返回：toasts 列表 + push 函数 + 渲染节点。 */
export interface ToastController {
  readonly toasts: readonly ToastItem[]
  readonly push: (kind: ToastKind, message: string, duration?: number) => void
  readonly dismiss: (id: number) => void
  readonly viewport: React.ReactElement
}

export function useToast(labels: ToastLabels): ToastController {
  const [toasts, setToasts] = useState<readonly ToastItem[]>([])
  // 计时器表：id → setTimeout handle，方便 dismiss 取消。
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())
  // 截止时刻表：id → 绝对时刻（毫秒）。暂停时换存「剩余时长」，恢复时再折回绝对时刻。
  const deadlinesRef = useRef<Map<number, number>>(new Map())

  const dismiss = useCallback((id: number) => {
    setToasts(current => current.filter(toast => toast.id !== id))
    const timer = timersRef.current.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      timersRef.current.delete(id)
    }
    deadlinesRef.current.delete(id)
  }, [])

  /** 悬停/聚焦：停表，记住剩余时长。 */
  const pause = useCallback((id: number) => {
    const timer = timersRef.current.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      timersRef.current.delete(id)
    }
    const deadline = deadlinesRef.current.get(id)
    if (deadline !== undefined) deadlinesRef.current.set(id, deadline - Date.now())
  }, [])

  /** 离开/失焦：按剩余时长续表。 */
  const resume = useCallback((id: number) => {
    const left = deadlinesRef.current.get(id)
    if (left === undefined) return
    deadlinesRef.current.set(id, Date.now() + left)
    timersRef.current.set(id, setTimeout(() => { dismiss(id) }, left))
  }, [dismiss])

  const push = useCallback((kind: ToastKind, message: string, duration?: number) => {
    toastIdCursor += 1
    const id = toastIdCursor
    const ms = duration ?? DEFAULT_DURATION[kind]
    const item: ToastItem = { id, kind, message, duration: ms }
    setToasts(current => {
      const next = [...current, item]
      // 超出可见上限：丢最旧的（连同它的计时器）。
      const overflow = next.length > MAX_VISIBLE ? next.slice(0, next.length - MAX_VISIBLE) : []
      for (const old of overflow) {
        const timer = timersRef.current.get(old.id)
        if (timer !== undefined) {
          clearTimeout(timer)
          timersRef.current.delete(old.id)
        }
        deadlinesRef.current.delete(old.id)
      }
      return next.slice(-MAX_VISIBLE)
    })
    deadlinesRef.current.set(id, Date.now() + ms)
    const timer = setTimeout(() => { dismiss(id) }, ms)
    timersRef.current.set(id, timer)
  }, [dismiss])

  useEffect(() => () => {
    for (const timer of timersRef.current.values()) clearTimeout(timer)
    timersRef.current.clear()
    deadlinesRef.current.clear()
  }, [])

  const viewport = (
    <ToastViewport items={toasts} onDismiss={dismiss} onPause={pause} onResume={resume} labels={labels} />
  )

  return { toasts, push, dismiss, viewport }
}