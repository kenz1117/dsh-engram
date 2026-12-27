/**
 * Memory 工作面 · Timeline：情景时间线（按会话分组 + 邻近扩展）。
 * 形状与服务器共用 src/types.ts：形状对不上是编译错误，不会变成「点开邻近时视图崩掉」。
 * @module @kenz1117/dsh-engram/client/views/memory/TimelinePanel
 */

import { useState } from 'react'
import styles from '../../panel.module.css'
import { useQuery } from '../../query/useQuery.ts'
import { EmptyState, kindLabel, type T } from '../../ui/panel-kit.tsx'
import { FailureNotice } from '../../ui/FailureNotice.tsx'
import { fmtTime } from '../../ui/model.ts'
import type {
  EpisodeTimelineAround,
  EpisodeTimelineAroundResponse,
  EpisodeTimelineGroupsResponse,
  EpisodeTimelineRow,
} from '../../../types.ts'

/* 情景时间线的载荷形状与服务器共用（src/types.ts）：形状对不上是编译错误，
   不会再变成「点「邻近」时视图崩掉」。 */
type EpisodeRowView = EpisodeTimelineRow
type EpisodeGroupsView = EpisodeTimelineGroupsResponse

/** 邻近扩展（around 模式）返回：锚点条目 + 窗口内的情景邻居。 */
type EpisodeAroundView = EpisodeTimelineAround

/**
 * 情景时间线视图：按会话分组浏览 episode 往事，组头展示摄取期生成的一句话摘要；
 * 条目点「邻近」展开该时刻 ± 窗口的时间邻近扩展卡（回答「当时前后还发生了什么」）。
 */
export function EpisodeTimelineView({ t, scope, reloadTick }: {
  t: T
  scope: 'user' | 'project' | 'shared'
  /** 项目宫殿选择器（宿主仍在传；scope=project 时由 useQuery 的缓存键自动并入，不进路径/依赖）。 */
  project: string | null
  reloadTick: number
}): React.ReactElement {
  const [sinceDate, setSinceDate] = useState('')
  const [untilDate, setUntilDate] = useState('')
  const [sessionIdInput, setSessionIdInput] = useState('')
  /** 已应用的过滤条件：date/文本输入不即时触发请求，点「应用」才生效。 */
  const [applied, setApplied] = useState<{ readonly since: string; readonly until: string; readonly sessionId: string }>({ since: '', until: '', sessionId: '' })
  /** 邻近扩展的锚点条目 id（null = 未展开）。 */
  const [aroundId, setAroundId] = useState<string | null>(null)
  // 分组查询迁 useQuery（0.13.25）：参数来自 applied 筛选，reloadTick 走 rev 重载信号，
  // groups 为 0 判空态；project 选择器由缓存键并入，路径里不拼选择器。
  const params = new URLSearchParams({ scope })
  // date input 值按本地时区折算成当天首尾毫秒（T00:00:00 / T23:59:59.999）。
  if (applied.since !== '') params.set('since', String(new Date(`${applied.since}T00:00:00`).getTime()))
  if (applied.until !== '') params.set('until', String(new Date(`${applied.until}T23:59:59.999`).getTime()))
  if (applied.sessionId !== '') params.set('sessionId', applied.sessionId)
  const groupsQ = useQuery<EpisodeGroupsView>(`episode-timeline?${params.toString()}`, {
    rev: reloadTick,
    isEmpty: view => view.groups.length === 0,
    keepPreviousData: true,
  })
  // 邻近扩展（点「邻近」才发）也迁 useQuery：未选中锚点 = null 不发；
  // aroundBusy 改由在途状态推导，语义不变（请求期间禁用行内「邻近」按钮）。
  const aroundQ = useQuery<EpisodeTimelineAroundResponse>(aroundId === null
    ? null
    : `episode-timeline?scope=${scope}&around=${encodeURIComponent(aroundId)}`)
  const around: EpisodeAroundView | null = aroundQ.data?.around ?? null
  const aroundBusy = aroundQ.kind === 'loading'
  /** 软失败（有数据、后台刷新失败）：任一条查询旧数据在场即提示，不阻塞渲染。 */
  const staleHint = (groupsQ.error !== undefined && groupsQ.data !== undefined)
    || (aroundQ.error !== undefined && aroundQ.data !== undefined)
  // 服务器的形状是 `{ around: { anchor, neighbors } }`（同一条路由在分组模式下回
  // `{ groups }`），这里必须取出内层：直接当 `EpisodeAroundView` 用会得到
  // `anchor === undefined`，渲染锚点行时读 `.id` 就把整个视图带崩了。
  const aroundMissing = aroundQ.data !== undefined && aroundQ.data.around === undefined

  /** 展开邻近扩展：以该条目为锚点查同库 ±60 分钟窗口内的情景（窗口由 host 缺省）。 */
  const openAround = (id: string): void => { setAroundId(id) }

  /** 条目行：时刻 + 房间 + 内容 + 邻近按钮；id 放 title 便于复制。 */
  const renderRow = (row: EpisodeRowView): React.ReactElement => (
    <div key={row.id} className={styles.episodeRow} title={row.id}>
      <time className={styles.episodeRowTime}>{fmtTime(row.createdAt)}</time>
      <span className={styles.episodeRowKind}>{kindLabel(t, row.kind)}</span>
      <span className={styles.episodeRowText}>{row.content}</span>
      <button type="button" className={styles.button} disabled={aroundBusy}
        onClick={() => { openAround(row.id) }}>
        {t('episodeNearby')}
      </button>
    </div>
  )

  return (
    <>
      {/* v0.8.9 过滤行收进工具条卡。 */}
      <div className={styles.toolbarCard}>
        <input type="date" className={styles.input} value={sinceDate} aria-label={t('episodeSince')}
          onChange={event => { setSinceDate(event.target.value) }} />
        <span className={styles.episodeRangeSep} aria-hidden="true">–</span>
        <input type="date" className={styles.input} value={untilDate} aria-label={t('episodeUntil')}
          onChange={event => { setUntilDate(event.target.value) }} />
        <input className={`${styles.input} ${styles.search}`} placeholder={t('episodeSessionId')} value={sessionIdInput}
          onChange={event => { setSessionIdInput(event.target.value) }} />
        <button type="button" className={`${styles.button} ${styles.primary}`}
          onClick={() => { setApplied({ since: sinceDate, until: untilDate, sessionId: sessionIdInput.trim() }); setAroundId(null) }}>
          {t('episodeApply')}
        </button>
        <button type="button" className={styles.button}
          onClick={() => {
            setSinceDate(''); setUntilDate(''); setSessionIdInput('')
            setApplied({ since: '', until: '', sessionId: '' }); setAroundId(null)
          }}>
          {t('episodeReset')}
        </button>
      </div>
      {/* 软失败：后台刷新失败但旧数据还在——照常显示，在工具行下加一行不阻塞的提示。 */}
      {staleHint && <span className={styles.sectionHint}>{t('queryStaleHint')}</span>}
      {/* 硬失败：分组 / 邻近扩展各自的错误码词典人话块 + 重试。 */}
      {groupsQ.kind === 'error' && <FailureNotice t={t} failure={groupsQ.error} onRetry={groupsQ.refetch} />}
      {aroundQ.kind === 'error' && <FailureNotice t={t} failure={aroundQ.error} onRetry={aroundQ.refetch} />}
      {aroundMissing && <div className={styles.expandLoading}>{t('loadFailed', { msg: t('episodeAroundMissing') })}</div>}
      {around !== null && (
        <section className={`${styles.panelCard} ${styles.episodeAround}`}>
          <header className={styles.episodeAroundHead}>
            <b>{t('episodeAroundTitle')}</b>
            <button type="button" className={styles.button} onClick={() => { setAroundId(null) }}>
              {t('episodeClose')}
            </button>
          </header>
          {around.anchor !== undefined && renderRow(around.anchor)}
          {(around.neighbors ?? []).length === 0
            ? <p className={styles.sectionHint}>{t('episodeAroundEmpty')}</p>
            : (around.neighbors ?? []).map(renderRow)}
        </section>
      )}
      {groupsQ.kind === 'loading' && <div className={styles.expandLoading}>{t('loading')}</div>}
      {groupsQ.kind === 'empty' && <EmptyState title={t('episodeNoGroups')} hint={t('emptyHint')} />}
      {groupsQ.data?.groups.map(group => (
        <section key={group.sessionId ?? 'none'} className={styles.panelCard}>
          <header className={styles.episodeHead}>
            {group.summary === undefined
              ? <p className={`${styles.episodeSummary} ${styles.episodeSummaryMissing}`}>{t('episodeSummaryMissing')}</p>
              : <p className={styles.episodeSummary}>{group.summary}</p>}
            <span className={styles.episodeHeadMeta}>
              {group.sessionId === null ? t('episodeNoSession') : `#${group.sessionId}`}
              {' · '}
              {new Date(group.startedAt).toLocaleDateString()} ~ {new Date(group.endedAt).toLocaleDateString()}
              {' · '}
              {t('episodeEntries', { n: group.episodes.length })}
            </span>
          </header>
          <div>{group.episodes.map(renderRow)}</div>
        </section>
      ))}
    </>
  )
}
