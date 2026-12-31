/**
 * 词级差异：把两条互相矛盾的记忆切成 token，用 LCS 标出各自独有的片段。
 * 零 React / 零依赖；只给治理页的并排对照加 <mark> 高亮用，不做合并算法。
 * @module @kenz1117/dsh-engram/client/views/diffText
 */

export interface DiffSegment {
  readonly kind: 'same' | 'change'
  readonly text: string
}

export interface DiffPair {
  readonly a: readonly DiffSegment[]
  readonly b: readonly DiffSegment[]
}

/** 超过这个 token 数就不做 LCS：矛盾记忆通常很短，超长正文直接原样展示（不高亮也不卡页面）。 */
const MAX_TOKENS = 600

/** 切成比较 token：CJK 单字、拉丁词/数字（含路径与 id 常用符号）、空白、其余标点各自成段。 */
function tokenize(text: string): readonly string[] {
  return text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9_./:@#%+-]+|\s+|[^\sA-Za-z0-9_./:@#%+-\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []
}

function push(segments: DiffSegment[], kind: DiffSegment['kind'], text: string | undefined): void {
  if (text === undefined || text === '') return
  const last = segments[segments.length - 1]
  if (last !== undefined && last.kind === kind) segments[segments.length - 1] = { kind, text: last.text + text }
  else segments.push({ kind, text })
}

/** 两条文本的逐 token 差异；相同文本返回单个 same 段，超长输入退回整段 same。 */
export function diffPair(a: string, b: string): DiffPair {
  const ta = tokenize(a)
  const tb = tokenize(b)
  const whole = (text: string): readonly DiffSegment[] => [{ kind: 'same', text }]
  if (a === b) return { a: whole(a), b: whole(b) }
  if (ta.length > MAX_TOKENS || tb.length > MAX_TOKENS) return { a: whole(a), b: whole(b) }
  const n = ta.length
  const m = tb.length
  // lcs[i][j] = ta[i..] 与 tb[j..] 的最长公共子序列长度
  const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i]!
    const next = lcs[i + 1]!
    for (let j = m - 1; j >= 0; j--) {
      row[j] = ta[i] === tb[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!)
    }
  }
  const outA: DiffSegment[] = []
  const outB: DiffSegment[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (ta[i] === tb[j]) {
      push(outA, 'same', ta[i])
      push(outB, 'same', tb[j])
      i++
      j++
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      push(outA, 'change', ta[i])
      i++
    } else {
      push(outB, 'change', tb[j])
      j++
    }
  }
  while (i < n) push(outA, 'change', ta[i++])
  while (j < m) push(outB, 'change', tb[j++])
  return { a: outA, b: outB }
}
