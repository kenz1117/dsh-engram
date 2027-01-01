/**
 * Recall workface：真实召回实验台。
 * 输入查询跑真实检索，展示命中道（关键词/语义/边扩展）、得分与稳定身份 provenance；
 * 降级（向量不可用）必须显式标出，不能让关键词结果冒充完整召回。
 * 空态教人（B2 0.13.26）：没搜过给示例/最近查询小片，没搜到给「换说法再试」提示。
 * @module @kenz1117/dsh-engram/client/views/RecallView
 */

import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import styles from '../panel.module.css'
import { api, isProjectResolvingError, toQueryFailure } from '../rpc.ts'
import type { QueryFailure } from '../query/core.ts'
import { EmptyState, kindLabel, roomPillClass, SelectField, type T } from '../ui/panel-kit.tsx'
import { FailureNotice } from '../ui/FailureNotice.tsx'
import { IdentityBadge } from '../ui/IdentityBadge.tsx'
import { clearRecentQueries, loadRecentQueries, pushRecentQuery } from '../ui/recallStorage.ts'

interface RecallHit {
  readonly id: string
  readonly memoryId: string
  readonly revisionId: string
  readonly score: number
  readonly via: 'fts' | 'vec' | 'both'
  readonly viaEdge?: { readonly from: string; readonly type: string }
  readonly scope: string
  readonly kind: string
  readonly content: string
}

interface RecallResult {
  readonly degraded: boolean
  readonly hits: readonly RecallHit[]
}

interface RecallViewProps {
  readonly t: T
  readonly scope: 'user' | 'project' | 'shared'
  readonly onSelect?: (id: string) => void
}

/** via 枚举 → 词典键；键面放宽为 string，未知枚举回退原文（U13，不抛错）。 */
const VIA_KEY: Record<string, Parameters<T>[0]> = { fts: 'viaFts', vec: 'viaVec', both: 'viaBoth' }

/** via → 本地化标签：取不到键就显示枚举原文。 */
function viaLabel(t: T, via: string): string {
  const key = VIA_KEY[via]
  return key === undefined ? via : t(key)
}

/** 示例查询的词典键：空态时铺在搜索框下面，点一片即搜，教人「这里能搜什么」。 */
const EXAMPLE_KEYS = ['recallExample1', 'recallExample2', 'recallExample3', 'recallExample4'] as const

export function RecallView({ t, scope, onSelect }: RecallViewProps): ReactElement {
  const [query, setQuery] = useState('')
  const [recallScope, setRecallScope] = useState<string>(scope)
  const [result, setResult] = useState<RecallResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<QueryFailure | undefined>(undefined)
  // 最近查询：首帧从 localStorage 读，之后随每次真实搜索前移/入列（见 recallStorage.ts）。
  const [recent, setRecent] = useState<string[]>(() => loadRecentQueries())

  useEffect(() => { setRecallScope(scope) }, [scope])

  /** 发起检索：rawQuery 缺省取输入框当前值；示例/最近小片把片上文本直接传进来。
   *  只认 string——FailureNotice 的 onRetry 直接挂 onClick 时塞进来的是事件对象。 */
  const run = (rawQuery?: string): void => {
    const value = typeof rawQuery === 'string' ? rawQuery : query
    if (value.trim() === '' || busy) return
    setBusy(true)
    setRecent(pushRecentQuery(value))
    api<RecallResult>(`search-test?q=${encodeURIComponent(value.trim())}&scope=${recallScope}`, undefined, true)
      .then((data) => { setResult(data); setFailure(undefined) })
      .catch((recallError: unknown) => {
        // 清单还在解析不算失败：清掉 busy 即可，不渲染失败块。
        if (!isProjectResolvingError(recallError)) setFailure(toQueryFailure(recallError))
      })
      .finally(() => setBusy(false))
  }

  const hits = result?.hits ?? []
  /** 空态教人的两组小片：没搜过、或搜了但没命中时都显示，方便立刻再试。 */
  const startersVisible = failure === undefined && (result === null || hits.length === 0)
  return (
    <div>
      <div className={styles.recallSearch}>
        <div className={styles.sectionHead}>
          <h4 className={styles.sectionTitle}>{t('benchTitle')}</h4>
          <span className={styles.sectionHint}>{t('benchNote')}</span>
        </div>
        <div className={styles.benchBar}>
          <input className={`${styles.input} ${styles.search}`} aria-label={t('benchPlaceholder')} placeholder={t('benchPlaceholder')} value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') run() }} />
          <SelectField selectClassName={styles.input} value={recallScope} ariaLabel={t('benchScopeAll')}
            onChange={event => setRecallScope(event.target.value)}>
            <option value="all">{t('benchScopeAll')}</option>
            <option value="user">{t('scopeUser')}</option>
            <option value="project">{t('scopeProject')}</option>
            <option value="shared">{t('scopeShared')}</option>
          </SelectField>
          <button type="button" className={`${styles.button} ${styles.primary}`}
            disabled={busy || query.trim() === ''} onClick={() => run()}>{t('benchRun')}</button>
        </div>
        {failure !== undefined && <FailureNotice t={t} failure={failure} onRetry={() => run()} />}
        {result !== null && failure === undefined && (
          <div className={styles.benchMeta}>
            <span>{t('benchHits', { n: hits.length })}</span>
            {result.degraded && <span className={styles.degradedNote}>{t('benchDegraded')}</span>}
          </div>
        )}
        {result !== null && hits.length === 0 && failure === undefined && (
          <EmptyState title={t('benchEmpty')} hint={t('recallNoHitHint')} />
        )}
        {startersVisible && (
          <div className={styles.recallGroups}>
            <div>
              <span className={styles.fieldLabel}>{t('recallExamplesTitle')}</span>
              <div className={styles.chipRow}>
                {EXAMPLE_KEYS.map(key => (
                  <button key={key} type="button" className={`${styles.chip} ${styles.recallChip}`}
                    onClick={() => { const example = t(key); setQuery(example); run(example) }}>{t(key)}</button>
                ))}
              </div>
            </div>
            {recent.length > 0 && (
              <div>
                <div className={styles.recallGroupHead}>
                  <span className={styles.fieldLabel}>{t('recallRecentTitle')}</span>
                  <button type="button" aria-label={t('recallRecentClear')}
                    className={`${styles.button} ${styles.recallClear}`}
                    onClick={() => { clearRecentQueries(); setRecent([]) }}>{t('recallRecentClear')}</button>
                </div>
                <div className={styles.chipRow}>
                  {recent.map(item => (
                    <button key={item} type="button" className={`${styles.chip} ${styles.recallChip}`}
                      onClick={() => { setQuery(item); run(item) }}>{item}</button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      <div className={styles.benchList}>
        {hits.map(hit => (
          <div key={hit.id} className={styles.benchRow}>
            <div className={styles.benchHead}>
              <span className={styles.viaChip}>{viaLabel(t, hit.via)}</span>
              {hit.viaEdge !== undefined && (
                <span className={styles.viaChip}
                  title={`${hit.viaEdge.type} ${hit.viaEdge.from}`}>{t('viaEdgeLabel')} · {hit.viaEdge.type}</span>
              )}
              <span className={roomPillClass(hit.kind)}>{kindLabel(t, hit.kind)}</span>
              <span className={styles.benchScore}>{hit.score.toFixed(4)}</span>
            </div>
            <div className={styles.benchContent}>{hit.content}</div>
            <IdentityBadge memoryId={hit.memoryId} revisionId={hit.revisionId}
              memoryLabel="M" revisionLabel="R" />
            {onSelect !== undefined && (
              <button type="button" className={styles.button}
                onClick={() => { onSelect(hit.revisionId) }}>{t('benchInspect')}</button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
