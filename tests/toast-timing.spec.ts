import { describe, expect, it } from 'vitest'
// Toast 时长解析（B3 0.13.27）：零 React 纯函数，node 测试直导。
// 每条用例做过变异自检（改坏对应逻辑 → 用例变红 → 还原），详见交付报告。
import { ACTION_DURATION_MS, DEFAULT_DURATION, resolveToastDuration, type ToastKind } from '../src/client/ui/toastTiming.ts'

const KINDS: readonly ToastKind[] = ['info', 'success', 'warning', 'error', 'reset']

describe('resolveToastDuration', () => {
  it('显式时长优先：给了 explicit 就用它，与带不带操作无关', () => {
    for (const kind of KINDS) {
      expect(resolveToastDuration(kind, 900, false)).toBe(900)
      expect(resolveToastDuration(kind, 900, true)).toBe(900)
      expect(resolveToastDuration(kind, 0, false)).toBe(0)
    }
  })

  it('带操作按钮的条目默认停 8 秒（ACTION_DURATION_MS = 8000）', () => {
    expect(ACTION_DURATION_MS).toBe(8000)
    for (const kind of KINDS) {
      expect(resolveToastDuration(kind, undefined, true)).toBe(8000)
    }
  })

  it.each(KINDS)('%s：不带操作按钮按类型默认时长', kind => {
    expect(resolveToastDuration(kind, undefined, false)).toBe(DEFAULT_DURATION[kind])
  })

  it('DEFAULT_DURATION 全表：info/success 3 秒，warning/error/reset 5 秒', () => {
    expect(DEFAULT_DURATION).toEqual({ info: 3000, success: 3000, warning: 5000, error: 5000, reset: 5000 })
  })
})
