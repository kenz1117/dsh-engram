/**
 * 忘记 / 恢复的可逆批量操作 hook：正操作完成后弹带「撤销」按钮的 toast（默认停 8 秒），
 * 撤销 = 对成功的条目逐条调逆操作，撤销本身不再弹第二次撤销。
 * 批量语义在 ui/reversible.ts（零 React），这里只管 busy、toast 文案与刷新通知。
 * @module @kenz1117/dsh-engram/client/ui/useReversibleOps
 */

import { useCallback, useRef, useState } from 'react'
import type { ToastAction, ToastController } from '../Toast.tsx'
import { api } from '../rpc.ts'
import { applyReversible, type MemoryTarget, type ReversibleExec, type ReversibleResult, type ReversibleRoute } from './reversible.ts'
import type { T } from './panel-kit.tsx'

/** 依赖注入：翻译、toast 控制器与「数据变了」通知（接线方刷新列表用）。 */
export interface ReversibleOpsDeps { readonly t: T; readonly toast: ToastController; readonly onChanged: () => void }

/** hook 返回：busy 标记 + 一对互逆的批量操作。 */
export interface ReversibleOps {
  readonly busy: boolean
  /** forget / restore：成功后弹带「撤销」的提示；message 可覆盖提示正文（如整理建议的「已降级」），撤销按钮照加。 */
  readonly forget: (targets: readonly MemoryTarget[], extra?: Readonly<Record<string, string>>, message?: string) => Promise<ReversibleResult>
  readonly restore: (targets: readonly MemoryTarget[], extra?: Readonly<Record<string, string>>, message?: string) => Promise<ReversibleResult>
}

/** busy 撞车时的空结果：不出 toast、不动数据。 */
const EMPTY_RESULT: ReversibleResult = { done: [], failed: 0, firstError: null }

/** 单条执行器：POST 到 forget / restore 路由；project 选择器由 api() 自己并入 body，不在这里拼。 */
function execRoute(extra: Readonly<Record<string, string>> | undefined): ReversibleExec {
  return (route, target) => api(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: target.id, scope: target.scope, ...extra }),
  })
}

/** 批量操作 hook：forget / restore 互为撤销。 */
export function useReversibleOps(deps: ReversibleOpsDeps): ReversibleOps {
  const { t, toast, onChanged } = deps
  const [busy, setBusy] = useState(false)
  // busy 的同步镜像：async 回调里读 state 拿到的是旧值，重入判断用 ref。
  const busyRef = useRef(false)

  /** 撤销：只报失败、有成功就通知刷新；不再弹第二次撤销。 */
  const runUndo = useCallback(async (route: ReversibleRoute, done: readonly MemoryTarget[]): Promise<void> => {
    const result = await applyReversible(execRoute(undefined), route, done)
    if (result.failed > 0) toast.push('error', t('toastUndoFailed', { message: result.firstError ?? '' }))
    if (result.done.length > 0) onChanged()
  }, [t, toast, onChanged])

  const runForward = useCallback(async (
    route: ReversibleRoute,
    undoRoute: ReversibleRoute,
    targets: readonly MemoryTarget[],
    extra: Readonly<Record<string, string>> | undefined,
    message: string | undefined,
  ): Promise<ReversibleResult> => {
    if (busyRef.current) return EMPTY_RESULT
    busyRef.current = true
    setBusy(true)
    try {
      const result = await applyReversible(execRoute(extra), route, targets)
      if (result.failed > 0) {
        // 单条：带上原因（refurbActionFailed 的正文是通用的「执行失败：{msg}」）；批量：只报失败计数，逐条原因会刷屏。
        toast.push('error', targets.length === 1
          ? t('refurbActionFailed', { msg: result.firstError ?? '' })
          : t('batchFailedSome', { failed: result.failed, total: targets.length }))
      }
      if (result.done.length > 0) {
        const one = route === 'forget' ? t('toastForgotOne') : t('toastRestoredOne')
        const many = route === 'forget'
          ? t('toastForgotMany', { n: result.done.length })
          : t('toastRestoredMany', { n: result.done.length })
        const action: ToastAction = { label: t('undo'), run: () => { void runUndo(undoRoute, result.done) } }
        toast.push('success', message ?? (result.done.length === 1 ? one : many), undefined, action)
      }
      onChanged()
      return result
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [t, toast, onChanged, runUndo])

  const forget = useCallback((targets: readonly MemoryTarget[], extra?: Readonly<Record<string, string>>, message?: string): Promise<ReversibleResult> =>
    runForward('forget', 'restore', targets, extra, message), [runForward])

  const restore = useCallback((targets: readonly MemoryTarget[], extra?: Readonly<Record<string, string>>, message?: string): Promise<ReversibleResult> =>
    runForward('restore', 'forget', targets, extra, message), [runForward])

  return { busy, forget, restore }
}
