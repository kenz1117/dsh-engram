/**
 * Memory 工作面 · Records：陈展列表（筛选 / 分页 / 批量遗忘与恢复 / 行内展开入口）。
 * 本面板自己拥有查询状态与列表请求——数据只在 Memory·Records 打开时才拉，
 * 其它工作面不再为一份看不见的列表付请求代价。
 * @module @kenz1117/dsh-engram/client/views/memory/RecordsPanel
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import styles from '../../panel.module.css'
import { api } from '../../rpc.ts'
import { useQuery } from '../../query/useQuery.ts'
import { useDebouncedValue } from '../../ui/useDebouncedValue.ts'
import { usePersistedState, usePersistedString } from '../../UiStorage.ts'
import { EmptyState, kindLabel, KINDS, roomPillClass, type T } from '../../ui/panel-kit.tsx'
import { fmtTime, type ListResult, type MemoryRow, PAGE_SIZE, relTime, SCOPE_KEY, sourceLabel, STATUS_HINT_KEY, STATUS_KEY } from '../../ui/model.ts'
import type { ToastController } from '../../Toast.tsx'

/** 外部对列表过滤的请求（角标「今日到期」、Atlas 房间跳转）。 */
export type RecordsRequest =
  | { readonly kind: 'due' }
  | { readonly kind: 'room'; readonly value: string }
  | null

export interface RecordsPanelProps {
  readonly t: T
  readonly scope: 'user' | 'project' | 'shared'
  /** 项目宫殿选择器（仅作重载依赖；注入在 api() 里做）。 */
  readonly project: string | null
  /** 面板级重载信号：任何写操作后 +1，列表重新拉取。 */
  readonly reloadTick: number
  /** 今日到期的条目 id 集合（复习调度今天到期；页内过滤用）。 */
  readonly dueIds: ReadonlySet<string>
  /** 打开行内展开（review / edit）。 */
  readonly onToggle: (record: MemoryRow, kind: 'review' | 'edit') => void
  /** 写操作完成后的回调：让总览遥测等跟着重取。 */
  readonly onChanged: () => void
  readonly toast: ToastController
  /** 外部过滤请求（一次性）。 */
  readonly request: RecordsRequest
  /** 请求已被应用（宿主清空请求，避免重复应用）。 */
  readonly onRequestApplied: () => void
}

export function RecordsPanel({
  t, scope, project, reloadTick, dueIds, onToggle, onChanged, toast, request, onRequestApplied,
}: RecordsPanelProps): ReactElement {
  /** 库顶 status / kind / q 过滤器（持久化）。 */
  const [status, setStatus] = usePersistedState<string>('library.status', 'all', ['all', 'active', 'archived', 'forgotten'])
  const [kind, setKind] = usePersistedState<string>('library.kind', 'all', ['all', 'fact', 'preference', 'decision', 'episode', 'skill'])
  const [q, setQ] = usePersistedString('library.q', '')
  /** 排序：time = 开馆时间倒序；tour = 固定巡游路线桩位顺序。 */
  const [sort, setSort] = usePersistedState<'time' | 'tour'>('library.sort', 'time', ['time', 'tour'])
  /** 今日到期筛选：只显示复习调度今天到期的条目。 */
  const [dueOnly, setDueOnly] = useState(false)
  const [offset, setOffset] = useState(0)
  /** U10：搜索词防抖 250ms——查询路径依赖防抖值，输入框仍由原文受控。 */
  const debouncedQ = useDebouncedValue(q, 250)
  // 列表查询迁 useQuery（0.13.25）：scope/status/kind/防抖 q/sort/offset 全在路径里，
  // reloadTick 走 rev 重载信号（写操作后父级 bump），total 为 0 判空态；
  // project 选择器由缓存键自动并入（不进路径/依赖），路径里不再拼 tick。
  // q 保留原文（输入法/词组中间空格），只在请求边界 trim——trim 过早会让含空格查询永远打不出来。
  const listParams = new URLSearchParams({
    scope, status, kind, redacted: 'all', limit: String(PAGE_SIZE), offset: String(offset),
  })
  if (debouncedQ.trim() !== '') listParams.set('q', debouncedQ.trim())
  if (sort === 'tour') listParams.set('sort', 'tour')
  const listQ = useQuery<ListResult>(`list?${listParams.toString()}`, {
    rev: reloadTick,
    isEmpty: data => data.total === 0,
    // 翻页 / 换筛选时先显示上一页，不闪骨架屏（与迁移前行为一致）。
    keepPreviousData: true,
  })
  const list = listQ.data ?? null
  /** U7：批量/单条操作进行中（`${mode}`），期间禁用动作按钮、忽略重复点击。 */
  const [mutationBusy, setMutationBusy] = useState(false)
  /** U9：列表滚动容器（.panelBody），翻页后回顶。 */
  const bodyRef = useRef<HTMLDivElement | null>(null)
  /** 批量选择：条目 id 集合（scope/过滤/翻页/搜索变更时清空）。 */
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  /** 批量遗忘的两段式确认。 */
  const [confirmForget, setConfirmForget] = useState(false)

  /** 切换 scope 或项目分库时回到第 1 页并清掉跨库无意义的选择态。 */
  // biome-ignore lint/correctness/useExhaustiveDependencies: scope/project 是分库边界——换库必须回到第 1 页并清空跨库选择
  useEffect(() => {
    setOffset(0)
    setSelected(new Set())
    setConfirmForget(false)
  }, [scope, project])

  /** 外部请求（角标 / 房间跳转）落地到过滤条件。 */
  useEffect(() => {
    if (request === null) return
    if (request.kind === 'due') setDueOnly(true)
    else setKind(request.value)
    setOffset(0)
    setSelected(new Set())
    onRequestApplied()
  }, [request, onRequestApplied, setKind])

  // U9：total 缩水（如批量遗忘后）时 offset 可能指到最后一页之外——夹回最后一个有效页首，
  // 消灭「第 2 / 1 页 + 暂无记忆」的鬼页。
  useEffect(() => {
    if (list === null) return
    const lastPageStart = Math.max(0, (Math.ceil(Math.max(list.total, 1) / PAGE_SIZE) - 1) * PAGE_SIZE)
    if (offset > lastPageStart) setOffset(lastPageStart)
  }, [list, offset])

  // U9：翻页后回到列表顶部（只在容器可达时做，不引入全局 DOM 查询）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: offset 只作触发器——页码变化时滚回顶部，函数体不需要读它
  useEffect(() => {
    bodyRef.current?.closest(`.${styles.panelBody}`)?.scrollTo({ top: 0 })
  }, [offset])

  /** 单条遗忘/恢复（U7：进行中忽略重复点击）。 */
  const act = (route: string, record: MemoryRow): void => {
    if (mutationBusy) return
    setMutationBusy(true)
    api(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: record.id, scope: record.scope }),
    })
      .then(onChanged)
      .catch((actError: Error) => { toast.push('error', actError.message) })
      .finally(() => { setMutationBusy(false) })
  }

  const allRecords = list?.records ?? []
  // 「今日到期」筛选是页内视图过滤（复习调度今天到期的 id 白名单）；分页仍按库内全量计算。
  const pageRecords = dueOnly ? allRecords.filter(record => dueIds.has(record.id)) : allRecords
  const selectedRecords = pageRecords.filter(record => selected.has(record.id))
  const forgetable = selectedRecords.filter(record => record.status === 'active').length
  const restorable = selectedRecords.length - forgetable
  const allSelected = pageRecords.length > 0 && pageRecords.every(record => selected.has(record.id))

  const toggleSelect = (id: string): void => {
    setSelected(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const clearSelection = (): void => { setSelected(new Set()); setConfirmForget(false) }

  const toggleAllPage = (): void => {
    setSelected(current => {
      const next = new Set(current)
      if (allSelected) for (const record of pageRecords) next.delete(record.id)
      else for (const record of pageRecords) next.add(record.id)
      return next
    })
  }

  /**
   * 批量执行：逐条调单条 API（回环毫秒级），单条失败不阻塞其余；完成即刷新并清空选择。
   * U7：allSettled 的失败结果不再吞掉——数一数拒绝条数，弹一条失败计数 toast。
   */
  const runBatch = (mode: 'forget' | 'restore'): void => {
    if (mutationBusy) return
    const targets = mode === 'forget'
      ? selectedRecords.filter(record => record.status === 'active')
      : selectedRecords.filter(record => record.status !== 'active')
    if (targets.length === 0) return
    setMutationBusy(true)
    void Promise.allSettled(targets.map(target => api(mode, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: target.id, scope: target.scope }),
    }))).then(results => {
      const failed = results.filter(result => result.status === 'rejected').length
      if (failed > 0) toast.push('error', t('batchFailedSome', { failed, total: targets.length }))
      clearSelection()
      onChanged()
    }).finally(() => { setMutationBusy(false) })
  }

  const armBatchForget = (): void => {
    // 确认态保持到用户点击确认执行或清空选择，不做自动复位（3 秒窗口曾导致执行落空）。
    if (confirmForget) { runBatch('forget'); return }
    setConfirmForget(true)
  }

  const page = Math.floor(offset / PAGE_SIZE) + 1
  const pages = list === null ? 1 : Math.max(1, Math.ceil(list.total / PAGE_SIZE))

  return (
    <div ref={bodyRef}>
      {/* v0.8.9 工具行收进工具条卡;房间 chips 仍单独一行。 */}
      <div className={styles.toolbarCard}>
        <span className={styles.searchBox}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M16.5 16.5 L21 21" /></svg>
          <input className={`${styles.input} ${styles.search}`} placeholder={t('searchPlaceholder')} value={q}
            onChange={event => { setQ(event.target.value); setOffset(0); clearSelection() }} />
        </span>
        <div className={styles.segGroup}>
          {([
            ['all', t('allStatuses'), undefined],
            ['active', t('statusActive'), t('hintStatusActive')],
            ['archived', t('statusArchived'), t('hintStatusArchived')],
            ['forgotten', t('statusForgotten'), t('hintStatusForgotten')],
          ] as const).map(([value, label, hint]) => (
            // U13：可见文本做 aria-label，悬浮说明挪到 aria-describedby/title，并声明 aria-pressed。
            <button key={value} type="button"
              className={status === value ? `${styles.segItem} ${styles.on}` : styles.segItem}
              aria-pressed={status === value}
              aria-label={label} title={hint}
              onClick={() => { setStatus(value); setOffset(0); clearSelection() }}>
              {label}
            </button>
          ))}
        </div>
        {/* 复习调度今天到期的条目（消费者是 agent，这里只做观测筛选）。
            单独一个按钮不嵌 .segGroup（没有玻璃指示器可滑动）；用 .chip/.chipOn 的视觉语言
            让激活态有清晰品牌色提示，跟其他激活态一致。悬浮说明写明「agent 自动处理、
            你无需操作」——旧措辞「今日到期」看着像待办，制造焦虑（#61）。 */}
        <button type="button" aria-pressed={dueOnly}
          className={dueOnly ? `${styles.chip} ${styles.chipOn}` : styles.chip}
          title={t('hintDue')} aria-label={t('hintDue')}
          onClick={() => { setDueOnly(!dueOnly); setOffset(0); clearSelection() }}>
          {t('filterDueToday')}
        </button>
        <div className={styles.segGroup}>
          {([['time', t('sortTime'), undefined], ['tour', t('sortTour'), t('hintTour')]] as const).map(([value, label, hint]) => (
            <button key={value} type="button"
              className={sort === value ? `${styles.segItem} ${styles.on}` : styles.segItem}
              aria-pressed={sort === value}
              aria-label={label} title={hint}
              onClick={() => { setSort(value); setOffset(0); clearSelection() }}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className={styles.chipRow}>
        {([
          ['all', t('allKinds')],
          ...KINDS.map(option => [option, kindLabel(t, option)] as const),
        ] as const).map(([value, label]) => (
          <button key={value} type="button" aria-pressed={kind === value}
            className={kind === value ? `${styles.chip} ${styles.chipOn}` : styles.chip}
            onClick={() => { setKind(value); setOffset(0); clearSelection() }}>
            {label}
          </button>
        ))}
      </div>

      {/* 软失败：后台刷新失败但旧数据还在——照常显示，在工具行下加一行不阻塞的提示。 */}
      {listQ.error !== undefined && list !== null && (
        <span className={styles.sectionHint}>{t('queryStaleHint')}</span>
      )}

      {selected.size > 0 && (
        <div className={styles.batchBar}>
          <span>{t('selectedCount', { n: selected.size })}</span>
          <button type="button" className={styles.button} onClick={toggleAllPage}>
            {allSelected ? t('deselectAll') : t('selectAll')}
          </button>
          <button type="button" className={styles.button} disabled={restorable === 0 || mutationBusy}
            onClick={() => runBatch('restore')}>{t('batchRestore', { n: restorable })}</button>
          <button type="button"
            className={confirmForget ? `${styles.button} ${styles.danger}` : styles.button}
            disabled={forgetable === 0 || mutationBusy}
            onClick={armBatchForget}>
            {confirmForget ? t('batchForgetConfirm', { n: forgetable }) : t('batchForget', { n: forgetable })}
          </button>
          <button type="button" className={styles.button} onClick={clearSelection}>{t('clearSelection')}</button>
        </div>
      )}

      {listQ.kind === 'error' && (
        <>
          <EmptyState title={t('loadFailed', { msg: listQ.error?.message ?? '' })} hint={t('emptyHint')} />
          <div className={styles.expandLoading}>
            <button type="button" className={styles.button} onClick={listQ.refetch}>{t('retry')}</button>
          </div>
        </>
      )}
      {listQ.kind === 'loading' && (
        <div className={styles.skeletonList}>
          {[0, 1, 2, 3].map(index => (
            <div key={index} className={styles.skeleton} style={{ animationDelay: `${String(index * 60)}ms` }}><i /><i /><i /></div>
          ))}
        </div>
      )}
      {listQ.data !== undefined && pageRecords.length === 0 && (
        <EmptyState title={t('empty')} hint={t('emptyHint')} />
      )}

      {pageRecords.length > 0 && (
        <div className={styles.itemList}>
          {pageRecords.map((record, index) => (
            <div key={record.id}
              className={selected.has(record.id) ? `${styles.item} ${styles.selected}` : styles.item}
              style={{ animationDelay: `${String(Math.min(index, 12) * 36)}ms` }}>
              <input type="checkbox" className={styles.itemCheck} checked={selected.has(record.id)}
                aria-label={record.content.slice(0, 24)} onChange={() => toggleSelect(record.id)} />
              <div className={styles.itemBody}>
                <div className={styles.itemTags}>
                  <span className={`${styles.pill} ${styles[`status${record.status.charAt(0).toUpperCase()}${record.status.slice(1)}`] ?? ''}`}
                    title={t(STATUS_HINT_KEY[record.status])}>{t(STATUS_KEY[record.status])}</span>
                  <span className={roomPillClass(record.kind)}>{kindLabel(t, record.kind)}</span>
                  {record.slot !== undefined && (
                    <span className={styles.pill}>{record.slot.room}#{record.slot.index}</span>
                  )}
                  {record.content.includes('[REDACTED:') && (
                    <span className={`${styles.pill} ${styles.redacted}`}>{t('tagRedacted')}</span>
                  )}
                  {record.outcome !== undefined && (
                    <span className={`${styles.pill} ${record.outcome === 'success' ? styles.outcomeSuccess : styles.outcomeFailure}`}>
                      {record.outcome === 'success' ? t('tagOutcomeSuccess') : t('tagOutcomeFailure')}
                    </span>
                  )}
                  <span className={styles.itemStamp} title={fmtTime(record.createdAt)}>
                    {t(SCOPE_KEY[record.scope])} · {relTime(t, record.createdAt)}
                  </span>
                </div>
                <div className={styles.content}>{record.content}</div>
                <div className={styles.itemMeta}>
                  <span title={t('hintImportance')}><b>{t('importance')}</b> {record.importance.toFixed(2)}</span>
                  <span title={t('hintConfidence')}><b>{t('confidence')}</b> {record.confidence.toFixed(2)}</span>
                  <span title={t('hintAccessCount')}>{t('accessCount', { n: record.accessCount })}</span>
                  <span>{sourceLabel(t, record)}</span>
                </div>
              </div>
              <div className={styles.itemOps}>
                <button type="button" className={styles.button}
                  onClick={() => { onToggle(record, 'review') }}>{t('detail')}</button>
                <button type="button" className={styles.button}
                  onClick={() => { onToggle(record, 'edit') }}>{t('edit')}</button>
                {record.status === 'active'
                  ? <button type="button" className={styles.button} title={t('hintForget')}
                      disabled={mutationBusy}
                      onClick={() => { act('forget', record) }}>{t('forget')}</button>
                  : <button type="button" className={styles.button}
                      disabled={mutationBusy}
                      onClick={() => { act('restore', record) }}>{t('restore')}</button>}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className={styles.pager}>
        <button type="button" className={styles.button} disabled={offset === 0} aria-label={t('prevPage')}
          onClick={() => { setOffset(Math.max(0, offset - PAGE_SIZE)); clearSelection() }}>‹</button>
        <span>{t('pagerInfo', { page, pages, total: list?.total ?? 0 })}</span>
        <button type="button" className={styles.button} disabled={list === null || offset + PAGE_SIZE >= list.total}
          aria-label={t('nextPage')}
          onClick={() => { setOffset(offset + PAGE_SIZE); clearSelection() }}>›</button>
      </div>
    </div>
  )
}
