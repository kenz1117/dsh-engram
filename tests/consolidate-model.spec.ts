/**
 * 手动整理响应判读（#99）：跑了 / 没有变更 / 正在整理 → 提示。
 *
 * 旧后端（<0.13.27）只回数字、没有 ran 字段，按「跑了」处理；新后端的三种结局各自
 * 走各自的文案，busy 时点名是哪个库。这里钉死判读规则，按钮只管渲染。
 * @module tests/consolidate-model
 */

import { describe, expect, it } from 'vitest'
import { consolidateNotice, consolidateOutcome } from '../src/client/ui/consolidateModel.ts'
import { makeT } from '../src/client/translate.ts'
import { zh } from '../src/client/locales/zh.ts'

const t = makeT('zh')

describe('consolidateOutcome', () => {
  it('没有 ran 字段的旧后端响应 = 跑了', () => {
    expect(consolidateOutcome({ archived: 0, merged: 1, skipped: 0, tookMs: 3 })).toBe('ran')
  })

  it('ran:true = 跑了；ran:false 按 reason 分 no-change / busy', () => {
    expect(consolidateOutcome({ ran: true, archived: 0, merged: 0, skipped: 0, tookMs: 1 })).toBe('ran')
    expect(consolidateOutcome({ ran: false, reason: 'no-change', scope: 'user' })).toBe('no-change')
    expect(consolidateOutcome({ ran: false, reason: 'busy', scope: 'user', busyScope: 'shared', busyForMs: 10 })).toBe('busy')
    // 未知 reason 兜底为 no-change（不会误报「正在整理」）。
    expect(consolidateOutcome({ ran: false, reason: 'something-new', scope: 'user' })).toBe('no-change')
  })
})

describe('consolidateNotice', () => {
  it('跑了：成功提示带合并 / 归档 / 跳过与耗时；缺数字显示「—」', () => {
    const notice = consolidateNotice({ ran: true, merged: 2, archived: 3, skipped: 1, tookMs: 42 }, t)
    expect(notice.level).toBe('success')
    expect(notice.text).toBe(zh.consolidateDone.replace('{merged}', '2').replace('{archived}', '3').replace('{skipped}', '1').replace('{ms}', '42'))
    const legacy = consolidateNotice({ merged: 0, archived: 0, skipped: 0 }, t)
    expect(legacy.level).toBe('success')
    expect(legacy.text).toContain('—')
  })

  it('没有变更：warning，不说成功', () => {
    const notice = consolidateNotice({ ran: false, reason: 'no-change', scope: 'user' }, t)
    expect(notice).toEqual({ level: 'warning', text: zh.consolidateNoChange })
  })

  it('正在整理：warning 并点名是哪个库（优先 busyScope）', () => {
    const notice = consolidateNotice({ ran: false, reason: 'busy', scope: 'user', busyScope: 'shared', busyForMs: 100 }, t)
    expect(notice.level).toBe('warning')
    expect(notice.text).toContain('shared')
    // 旧式/缺 busyScope 的响应退回请求里的 scope。
    expect(consolidateNotice({ ran: false, reason: 'busy', scope: 'user' }, t).text).toContain('user')
  })
})
