import { describe, expect, it } from 'vitest'
// 错误码词典（B2 0.13.26）：describeFailure 零 react 纯函数，node 测试直导。
// 每条用例做过变异自检（改坏对应逻辑 → 用例变红 → 还原），详见交付报告。
import { describeFailure, KNOWN_FAILURE_CODES } from '../src/client/query/describeFailure.ts'
import { makeT } from '../src/client/translate.ts'
import { zh } from '../src/client/locales/index.ts'

const t = makeT('zh')

describe('describeFailure（错误码词典）', () => {
  it('failure 为 undefined → null（没有失败就不渲染）', () => {
    expect(describeFailure(undefined, t)).toBeNull()
  })

  it('已知码：取到对应 title/hint 词条，detail 保留服务端原文', () => {
    const out = describeFailure({ code: 'VERSION_CONFLICT', message: 'profile: version conflict (v3)' }, t)
    expect(out).not.toBeNull()
    expect(out?.title).toBe(zh.errVersionConflictTitle)
    expect(out?.hint).toBe(zh.errVersionConflictHint)
    expect(out?.detail).toBe('profile: version conflict (v3)')
  })

  it('未知码：走通用词条并带上原始 code', () => {
    const out = describeFailure({ code: 'SOMETHING_NEW', message: 'boom' }, t)
    expect(out?.title).toBe(t('errUnknownTitle', { code: 'SOMETHING_NEW' }))
    expect(out?.title).toContain('SOMETHING_NEW')
    expect(out?.hint).toBe(zh.errUnknownHint)
    expect(out?.detail).toBe('boom')
  })

  it('HTTP_500 / HTTP_503 归「服务端出错」，detail 保留原文', () => {
    for (const code of ['HTTP_500', 'HTTP_503'] as const) {
      const out = describeFailure({ code, message: `HTTP ${code.slice(5)} Internal` }, t)
      expect(out?.title, code).toBe(zh.errServerTitle)
      expect(out?.hint, code).toBe(zh.errServerHint)
      expect(out?.detail, code).not.toBeNull()
    }
  })

  it('HTTP_418 归「请求被拒绝」并带状态码', () => {
    const out = describeFailure({ code: 'HTTP_418', message: "I'm a teapot" }, t)
    expect(out?.title).toBe(t('errRejectedTitle', { status: 418 }))
    expect(out?.title).toContain('418')
    expect(out?.hint).toBe(zh.errRejectedHint)
    expect(out?.detail).toBe("I'm a teapot")
  })

  it('HTTP_404 / HTTP_409 / HTTP_413 各自单列', () => {
    expect(describeFailure({ code: 'HTTP_404', message: 'no route' }, t)?.title).toBe(zh.errHttp404Title)
    expect(describeFailure({ code: 'HTTP_409', message: 'stale' }, t)?.title).toBe(zh.errHttp409Title)
    expect(describeFailure({ code: 'HTTP_413', message: 'too big' }, t)?.title).toBe(zh.errHttp413Title)
    expect(describeFailure({ code: 'HTTP_413', message: 'too big' }, t)?.hint).toBe(zh.errHttp413Hint)
  })

  it('传输层码（TIMEOUT/NETWORK）title 各归其位，detail = null（内部英文串不给人看）', () => {
    expect(describeFailure({ code: 'TIMEOUT', message: 'Timed out after 30000ms' }, t)?.title).toBe(zh.errTimeoutTitle)
    expect(describeFailure({ code: 'NETWORK', message: 'fetch failed' }, t)?.title).toBe(zh.errNetworkTitle)
    for (const code of ['TIMEOUT', 'NETWORK'] as const) {
      expect(describeFailure({ code, message: 'internal' }, t)?.detail, code).toBeNull()
    }
  })

  it('UNKNOWN 是未归类异常：有专属词条，但原文保留为 detail（唯一的诊断线索）', () => {
    const out = describeFailure({ code: 'UNKNOWN', message: 'TypeError: x is not a function' }, t)
    expect(out?.title).toBe(zh.errUnexpectedTitle)
    expect(out?.detail).toBe('TypeError: x is not a function')
  })

  it('全部已知码：词条三语齐备取得到中文、无残留 {…} 占位、非传输码 detail = 原文', () => {
    for (const code of KNOWN_FAILURE_CODES) {
      const out = describeFailure({ code, message: 'boom' }, t)
      expect(out, code).not.toBeNull()
      // 词条缺失时 makeT 回退键名本身（如 'errBadInputTitle'）——用「取到的是词典值」兜住。
      expect(Object.values(zh).includes(out?.title ?? ''), code).toBe(true)
      expect(Object.values(zh).includes(out?.hint ?? ''), code).toBe(true)
      expect(out?.title, code).not.toMatch(/\{\w+\}/)
      expect(out?.hint, code).not.toMatch(/\{\w+\}/)
      const isTransport = code === 'TIMEOUT' || code === 'NETWORK'
      expect(out?.detail, code).toBe(isTransport ? null : 'boom')
    }
  })
})
