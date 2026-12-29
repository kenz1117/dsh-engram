/**
 * 手动整理响应的判读（#99）：零 React、零 DOM——POST consolidate 的三种结局
 * （真跑了 / 没有变更 / 正在整理）怎么变成提示，集中在这里，node 单测直导
 * （tests/consolidate-model.spec.ts）。按钮与翻新清单的合并只管发请求与弹提示。
 *
 * 旧后端（<0.13.27）没有 ran / reason 字段、永远真跑：按「真跑了」处理，数字缺了显示「—」。
 * @module @kenz1117/dsh-engram/client/ui/consolidateModel
 */

import type { T } from './panel-kit.tsx'

/** POST consolidate 的响应（字段全可选：旧后端只回数字，新后端多带 ran / reason）。 */
export interface ConsolidateResponse {
  readonly ran?: boolean
  readonly reason?: string
  readonly scope?: string
  readonly busyScope?: string
  readonly busyForMs?: number
  readonly merged?: number
  readonly archived?: number
  readonly skipped?: number
  readonly tookMs?: number
}

/** 这次请求的结局：真跑了 / 没有变更被跳过 / 另一轮正在整理。 */
export type ConsolidateOutcome = 'ran' | 'no-change' | 'busy'

/**
 * 判读响应。`ran === false` 才是「没跑」——旧后端没有这个字段，一律按跑了处理。
 * @param result - 路由返回的 JSON。
 * @returns 结局。
 */
export function consolidateOutcome(result: ConsolidateResponse): ConsolidateOutcome {
  if (result.ran !== false) return 'ran'
  return result.reason === 'busy' ? 'busy' : 'no-change'
}

/**
 * 结局 → 提示。跑了给数字；没跑说清原因（进行中时点名是哪个库）。
 * @param result - 路由返回的 JSON。
 * @param t - 面板词典函数。
 * @returns 提示级别与文案。
 */
export function consolidateNotice(result: ConsolidateResponse, t: T): { readonly level: 'success' | 'warning'; readonly text: string } {
  const outcome = consolidateOutcome(result)
  if (outcome === 'busy') return { level: 'warning', text: t('consolidateBusy', { scope: result.busyScope ?? result.scope ?? '' }) }
  if (outcome === 'no-change') return { level: 'warning', text: t('consolidateNoChange') }
  return {
    level: 'success',
    text: t('consolidateDone', {
      merged: result.merged ?? '—',
      archived: result.archived ?? '—',
      skipped: result.skipped ?? '—',
      ms: result.tookMs ?? '—',
    }),
  }
}
