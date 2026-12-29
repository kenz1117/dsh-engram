/**
 * Toast 时长解析：零 React 小模块，把 Toast.tsx 的 kind 默认表与「带操作停更久」的规则
 * 抽到这里，让时长策略能脱离 React 在 node 测试里直导验证。
 * @module @kenz1117/dsh-engram/client/ui/toastTiming
 */

/** Toast 语义类型。 */
export type ToastKind = 'info' | 'success' | 'error' | 'warning' | 'reset'

/** 无操作按钮时的默认时长（毫秒）。 */
export const DEFAULT_DURATION: Record<ToastKind, number> = {
  info: 3000,
  success: 3000,
  warning: 5000,
  error: 5000,
  // «Сброс» — не ошибка и не удача: событие, которое случилось без участия человека
  // (истекло окно, предохранитель встал обратно). Держим на экране столько же,
  // сколько предупреждение, но цветом ниже по громкости.
  reset: 5000,
}

/** 带操作按钮（如撤销）的条目默认停 8 秒：够读完正文并点按钮，又不至于赖着不走（方案规定 5–10 秒）。 */
export const ACTION_DURATION_MS = 8000

/** 解析一条 Toast 的停留时长：显式指定优先；否则带操作按钮停 ACTION_DURATION_MS，再不然按 kind 默认。 */
export function resolveToastDuration(kind: ToastKind, explicit: number | undefined, hasAction: boolean): number {
  if (explicit !== undefined) return explicit
  return hasAction ? ACTION_DURATION_MS : DEFAULT_DURATION[kind]
}

