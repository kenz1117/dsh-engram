/**
 * 输入防抖（0.13.24 U10）：值稳定 `delayMs` 后才把「防抖值」推进给订阅方，
 * 搜索框等高频输入用它驱动取数 effect，输入框本身仍由原始值受控、保持跟手。
 * @module @kenz1117/dsh-engram/client/ui/useDebouncedValue
 */

import { useEffect, useState } from 'react'

/** 值稳定 delayMs 后返回新值；稳定期内返回旧值（首帧返回初值，不延迟首屏）。 */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => { setDebounced(value) }, delayMs)
    return () => { window.clearTimeout(timer) }
  }, [value, delayMs])
  return debounced
}
