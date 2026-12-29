/**
 * 页签级会话状态 hook：useState 的外形，值存在 tabStateStore 的会话仓里，
 * 组件因切页签 / 切工作面被卸载再挂回来时读回上次的值。
 * 用法约束：key 视为常量（挂载后不换）；不要存函数（更新函数与值函数分不清）；
 * 需要按库隔离的状态，在库变化时用 dropTabState / dropTabStateByPrefix 显式清掉。
 * @module @kenz1117/dsh-engram/client/ui/useTabState
 */

import { useCallback, useState } from 'react'
import { readTabState, writeTabState } from './tabStateStore.ts'

/** 与 React 的 setState 同形：新值，或「由当前值算出新值」的函数。 */
export type TabStateAction<T> = T | ((current: T) => T)

export function useTabState<T>(key: string, initial: () => T): [T, (action: TabStateAction<T>) => void] {
  const [value, setValue] = useState<T>(() => readTabState(key, initial))
  const set = useCallback((action: TabStateAction<T>) => {
    setValue(current => {
      const next = typeof action === 'function' ? (action as (held: T) => T)(current) : action
      writeTabState(key, next)
      return next
    })
  }, [key])
  return [value, set]
}
