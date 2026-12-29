/**
 * Memory 工作面 · Records：陈展列表（筛选 / 加载更多 / 可撤销的批量遗忘与恢复 / 行内展开入口）。
 * 到期筛选由服务端 list 的 due=1 直出（口径同 review-due），不再页内过滤到期 id；
 * 分页是「加载更多」——一次请求拉全量前 N 条（limit = 20 × 已加载页数，上限 500）；
 * 页数与勾选放会话仓（useTabState），切页签回来还在。
 * 本面板自己拥有查询状态与列表请求——数据只在 Memory·Records 打开时才拉，
 * 其它工作面不再为一份看不见的列表付请求代价。
 * @module @kenz1117/dsh-engram/client/views/memory/RecordsPanel
 */

import { useEffect, useRef } from 'react'
import type { ReactElement } from 'react'
import styles from '../../panel.module.css'
import { useQuery } from '../../query/useQuery.ts'
import { useDebouncedValue } from '../../ui/useDebouncedValue.ts'
import { listLimit, loadMoreView } from '../../ui/loadMore.ts'
import { useReversibleOps } from '../../ui/useReversibleOps.ts'
import { useTabState } from '../../ui/useTabState.ts'
import { usePersistedState, usePersistedString } from '../../UiStorage.ts'
import { EmptyState, kindLabel, KINDS, roomPillClass, type T } from '../../ui/panel-kit.tsx'
import { FailureNotice } from '../../ui/FailureNotice.tsx'
import { fmtTime, type ListResult, type MemoryRow, LOAD_MORE_CAP, PAGE_SIZE, relTime, SCOPE_KEY, sourceLabel, STATUS_HINT_KEY, STATUS_KEY } from '../../ui/model.ts'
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
  t, scope, project, reloadTick, onToggle, onChanged, toast, request, onRequestApplied,
}: RecordsPanelProps): ReactElement {
  /** 库顶 status / kind / q 过滤器（持久化）。 */
  const [status, setStatus] = usePersistedState<string>('library.status', 'all', ['all', 'active', 'archived', 'forgotten'])
  const [kind, setKind] = usePersistedState<string>('library.kind', 'all', ['all', 'fact', 'preference', 'decision', 'episode', 'skill'])
  const [q, setQ] = usePersistedString('library.q', '')
  /** 排序：time = 开馆时间倒序；tour = 固定巡游路线桩位顺序。 */
  const [sort, setSort] = usePersistedState<'time' | 'tour'>('library.sort', 'time', ['time', 'tour'])
  /** 今日到期筛选（持久化）：布尔经 'true' / 'false' 字符串进 localStorage，与 status/kind 同法。 */
  const [dueRaw, setDueRaw] = usePersistedState<'false' | 'true'>('library.due', 'false', ['false', 'true'])
  const dueOnly = dueRaw === 'true'
  /**
   * 已加载页数（会话仓，切页签回来还在）：limit = 20 × 页数、一次拉全量前 N 条，不做
   * offset 追加——追加在两次请求之间有新记忆写入时会重复或漏条，写操作后的整块重载
   * 也会把已加载的页折叠回去；单请求方案天然免疫这两类错位。
   */
  const [pages, setPages] = useTabState('records.pages', () => 1)
  /** U10：搜索词防抖 250ms——查询路径依赖防抖值，输入框仍由原文受控。 */
  const debouncedQ = useDebouncedValue(q, 250)
  // 列表查询迁 useQuery（0.13.25）：scope/status/kind/防抖 q/sort 全在路径里，due=1 由
  // 服务端直接筛到期（口径同 review-due，排序最逾期在前；旧方案只过滤前 50 个 id，多则漏），
  // reloadTick 走 rev 重载信号（写操作后父级 bump），total 为 0 判空态；
  // project 选择器由缓存键自动并入（不进路径/依赖），路径里不再拼 tick。
  // q 保留原文（输入法/词组中间空格），只在请求边界 trim——trim 过早会让含空格查询永远打不出来。
  const limit = listLimit(pages, PAGE_SIZE, LOAD_MORE_CAP)
  const listParams = new URLSearchParams({
    scope, status, kind, redacted: 'all', limit: String(limit), offset: '0',
  })
  if (dueOnly) listParams.set('due', '1')
  if (debouncedQ.trim() !== '') listParams.set('q', debouncedQ.trim())
  if (sort === 'tour') listParams.set('sort', 'tour')
  const listQ = useQuery<ListResult>(`list?${listParams.toString()}`, {
    rev: reloadTick,
    isEmpty: data => data.total === 0,
    // 加载更多 / 换筛选时先显示上一份数据，不闪骨架屏（与迁移前行为一致）。
    keepPreviousData: true,
  })
  const list = listQ.data ?? null
  // 忘记 / 恢复走可逆操作（B3）：成功后 hook 自己弹带「撤销」的 toast（8 秒）并通知刷新，
  // 部分失败的计数 toast 也在 hook 里——本面板只管喂 targets 与禁用按钮。
  const ops = useReversibleOps({ t, toast, onChanged })
  /** 批量选择：条目 id 集合（会话仓：切页签回来还在；scope/过滤/搜索变更时清空）。 */
  const [selected, setSelected] = useTabState<ReadonlySet<string>>('records.selected', () => new Set<string>())

  /** 切换 scope 或项目分库时回到第 1 页并清掉跨库无意义的选择态。 */
  // 挂载首跑不算换库：pages / selected 是会话仓状态，首跑清空会把「切页签回来还在」
  // 洗掉。上次的库记进 ref，与当前不同才重置；换库发生在面板外（切工作区后再进本页）
  // 由宿主 dropTabStateByPrefix('records.') 兜底。
  const lastLibrary = useRef({ scope, project })
  useEffect(() => {
    const held = lastLibrary.current
    if (held.scope === scope && held.project === project) return
    lastLibrary.current = { scope, project }
    setPages(1)
    setSelected(new Set())
  }, [scope, project, setPages, setSelected])

  /** 外部请求（角标 / 房间跳转）落地到过滤条件。 */
  useEffect(() => {
    if (request === null) return
    if (request.kind === 'due') {
      setDueRaw('true')
      // 到期口径只含启用中的记忆：状态筛停在 archived / forgotten 会出现误导人的「队列是空的」。
      if (status === 'archived' || status === 'forgotten') setStatus('all')
    } else {
      setKind(request.value)
    }
    setPages(1)
    setSelected(new Set())
    onRequestApplied()
  }, [request, onRequestApplied, setKind, setDueRaw, setStatus, setPages, setSelected, status])

  // U9 的鬼页夹回与「翻页回顶」随 offset 分页一起退役：加载更多永远从第 0 条拉全量前
  // N 条，total 缩水只会让下一次请求少拿，不存在「页首越界」的鬼页；内容追加也不需要回顶。

  const records = list?.records ?? []
  const selectedRecords = records.filter(record => selected.has(record.id))
  const forgetable = selectedRecords.filter(record => record.status === 'active').length
  const restorable = selectedRecords.length - forgetable
  const allSelected = records.length > 0 && records.every(record => selected.has(record.id))

  const toggleSelect = (id: string): void => {
    setSelected(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const clearSelection = (): void => { setSelected(new Set()) }

  const toggleAllPage = (): void => {
    setSelected(current => {
      const next = new Set(current)
      if (allSelected) for (const record of records) next.delete(record.id)
      else for (const record of records) next.add(record.id)
      return next
    })
  }

  /**
   * 批量执行可逆操作（B3）：forget 只喂启用中的、restore 只喂非启用中的；点按钮立即执行，
   * 误操作靠 toast 里的 8 秒「撤销」兜底，不再走两段式确认。成功 / 失败的 toast 与
   * onChanged 都在 ops 里，这里只负责收尾清空选择。
   */
  const runBatch = (mode: 'forget' | 'restore'): void => {
    const targets = (mode === 'forget'
      ? selectedRecords.filter(record => record.status === 'active')
      : selectedRecords.filter(record => record.status !== 'active')
    ).map(record => ({ id: record.id, scope: record.scope }))
    if (targets.length === 0) return
    const run = mode === 'forget' ? ops.forget : ops.restore
    void run(targets).then(() => { clearSelection() })
  }

  /** 底部提示区三态：全部已显示 / 还能加载 / 已到单请求上限。 */
  const view = loadMoreView(records.length, list?.total ?? 0, limit, LOAD_MORE_CAP)

  return (
    <div>
      {/* v0.8.9 工具行收进工具条卡;房间 chips 仍单独一行。 */}
      <div className={styles.toolbarCard}>
        <span className={styles.searchBox}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M16.5 16.5 L21 21" /></svg>
          <input className={`${styles.input} ${styles.search}`} placeholder={t('searchPlaceholder')} value={q}
            onChange={event => { setQ(event.target.value); setPages(1); clearSelection() }} />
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
              onClick={() => { setStatus(value); setPages(1); clearSelection() }}>
              {label}
            </button>
          ))}
        </div>
        {/* 复习调度今天到期的条目（消费者是 agent，这里只做观测筛选）。
            服务端 due=1 直出到期集合（口径同 review-due）；单独一个按钮不嵌 .segGroup
            （没有玻璃指示器可滑动）；用 .chip/.chipOn 的视觉语言让激活态有清晰品牌色
            提示。悬浮说明写明「agent 自动处理、你无需操作」——旧措辞「今日到期」看着
            像待办，制造焦虑（#61）。 */}
        <button type="button" aria-pressed={dueOnly}
          className={dueOnly ? `${styles.chip} ${styles.chipOn}` : styles.chip}
          title={t('hintDue')} aria-label={t('hintDue')}
          onClick={() => {
            const next = !dueOnly
            setDueRaw(next ? 'true' : 'false')
            // 到期口径只含启用中的记忆：状态筛停在 archived / forgotten 时打开队列，会落到误导人的空态。
            if (next && (status === 'archived' || status === 'forgotten')) setStatus('all')
            setPages(1)
            clearSelection()
          }}>
          {t('filterDueToday')}
        </button>
        <div className={styles.segGroup}>
          {([['time', t('sortTime'), undefined], ['tour', t('sortTour'), t('hintTour')]] as const).map(([value, label, hint]) => (
            <button key={value} type="button"
              className={sort === value ? `${styles.segItem} ${styles.on}` : styles.segItem}
              aria-pressed={sort === value}
              aria-label={label} title={hint}
              onClick={() => { setSort(value); setPages(1); clearSelection() }}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {/* 状态片行的可见说明：悬浮 title 在触屏够不着；一行弱化色小字说明三种状态意味着什么。 */}
      <p className={styles.visibleHint}>{t('statusFilterHint')}</p>
      <div className={styles.chipRow}>
        {([
          ['all', t('allKinds')],
          ...KINDS.map(option => [option, kindLabel(t, option)] as const),
        ] as const).map(([value, label]) => (
          <button key={value} type="button" aria-pressed={kind === value}
            className={kind === value ? `${styles.chip} ${styles.chipOn}` : styles.chip}
            onClick={() => { setKind(value); setPages(1); clearSelection() }}>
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
          <button type="button" className={styles.button} disabled={restorable === 0 || ops.busy}
            onClick={() => runBatch('restore')}>{t('batchRestore', { n: restorable })}</button>
          {/* 不再两段式确认：立即执行，误点靠 toast 里的 8 秒「撤销」救回（B3 方案既定）。 */}
          <button type="button" className={styles.button}
            disabled={forgetable === 0 || ops.busy}
            onClick={() => runBatch('forget')}>
            {t('batchForget', { n: forgetable })}
          </button>
          <button type="button" className={styles.button} onClick={clearSelection}>{t('clearSelection')}</button>
        </div>
      )}

      {/* 硬失败（没数据可显示）：错误码词典统一的人话块 + 重试（不再伪装成空态插画）。 */}
      {listQ.kind === 'error' && <FailureNotice t={t} failure={listQ.error} onRetry={listQ.refetch} />}
      {listQ.kind === 'loading' && (
        <div className={styles.skeletonList}>
          {[0, 1, 2, 3].map(index => (
            <div key={index} className={styles.skeleton} style={{ animationDelay: `${String(index * 60)}ms` }}><i /><i /><i /></div>
          ))}
        </div>
      )}
      {listQ.data !== undefined && records.length === 0 && (
        dueOnly
          ? <EmptyState title={t('dueEmptyTitle')} hint={t('dueEmptyHint')} />
          : <EmptyState title={t('empty')} hint={t('emptyHint')} />
      )}

      {records.length > 0 && (
        <div className={styles.itemList}>
          {records.map((record, index) => (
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
                      disabled={ops.busy}
                      onClick={() => { void ops.forget([{ id: record.id, scope: record.scope }]) }}>{t('forget')}</button>
                  : <button type="button" className={styles.button}
                      disabled={ops.busy}
                      onClick={() => { void ops.restore([{ id: record.id, scope: record.scope }]) }}>{t('restore')}</button>}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 底部提示区（加载更多）：三态由 loadMoreView 决定——全部已显示 / 还能加载 /
          已到单请求上限（提示缩小范围）。按钮在新一页请求在途时禁用，防止重复点击把
          pages 加两次。 */}
      {/* 首次加载与硬失败时不渲染（没有可计数的列表，旧分页器会闪一下「显示 0 / 共 0 条」）。 */}
      {list !== null && (
      <div className={styles.pager}>
        <span>{t('shownOfTotal', { shown: records.length, total: list.total })}</span>
        {view.kind === 'more' && (
          <button type="button" className={styles.button}
            disabled={listQ.isPlaceholderData || listQ.refreshing}
            onClick={() => { setPages(pages + 1) }}>
            {t('loadMoreCount', { n: view.remaining })}
          </button>
        )}
        {view.kind === 'cap' && (
          <span className={styles.sectionHint}>{t('loadMoreCapHint', { cap: LOAD_MORE_CAP })}</span>
        )}
      </div>
      )}
    </div>
  )
}
