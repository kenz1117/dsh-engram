import { describe, expect, it } from 'vitest'
import { diffPair } from '../src/client/views/diffText.ts'

describe('diffPair', () => {
  it('marks only the differing tokens on each side', () => {
    const { a, b } = diffPair('知识库入口以 AGENTS.md 为准', '知识库入口改为 README.md')
    const changedA = a.filter(seg => seg.kind === 'change').map(seg => seg.text).join('')
    const changedB = b.filter(seg => seg.kind === 'change').map(seg => seg.text).join('')
    expect(changedA).toContain('AGENTS.md')
    expect(changedA).not.toContain('README.md')
    expect(changedB).toContain('README.md')
    expect(changedB).not.toContain('AGENTS.md')
    const sameA = a.filter(seg => seg.kind === 'same').map(seg => seg.text).join('')
    expect(sameA).toContain('知识库入口')
  })

  it('returns a single same segment for identical text', () => {
    const { a, b } = diffPair('同一句话', '同一句话')
    expect(a).toEqual([{ kind: 'same', text: '同一句话' }])
    expect(b).toEqual([{ kind: 'same', text: '同一句话' }])
  })

  it('falls back to whole-text same when input exceeds the token cap', () => {
    const long = '字'.repeat(700)
    const { a, b } = diffPair(long, '另'.repeat(700))
    expect(a).toEqual([{ kind: 'same', text: long }])
    expect(b).toEqual([{ kind: 'same', text: '另'.repeat(700) }])
  })
})
