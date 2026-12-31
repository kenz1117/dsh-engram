/**
 * Governance workface：矛盾队列与治理审计。
 * 处置前完整展示双侧记忆与稳定身份；“改判为相关”保留两条，“闭馆此条”归档所选侧。
 * 只展示后端真实产出：矛盾来自 governance 路由，作业状态来自 jobs 路由。
 * @module @kenz1117/dsh-engram/client/views/GovernanceView
 */

import { Fragment, useState } from 'react'
import type { ReactElement } from 'react'
import type { ToastController } from '../Toast.tsx'
import styles from '../panel.module.css'
import { api } from '../rpc.ts'
import { useQuery } from '../query/useQuery.ts'
import { EmptyState, kindLabel, roomPillClass, type T } from '../ui/panel-kit.tsx'
import { FailureNotice } from '../ui/FailureNotice.tsx'
import { IdentityBadge } from '../ui/IdentityBadge.tsx'
import { useReversibleOps } from '../ui/useReversibleOps.ts'
import { diffPair } from './diffText.ts'

interface GovernanceSide {
  readonly id: string
  readonly memoryId: string
  readonly kind: string
  readonly content: string
  readonly status: string
}

interface GovernancePair {
  readonly first: GovernanceSide
  readonly second: GovernanceSide
  readonly createdAt: number
}

interface GovernanceList {
  readonly items: readonly GovernancePair[]
  readonly total: number
}

interface JobSummary {
  readonly id: string
  readonly kind: string
  readonly status: 'queued' | 'running' | 'done' | 'dead'
  readonly attempts: number
  readonly maxAttempts: number
  readonly lastError: string | null
}

interface JobsList {
  readonly available: boolean
  readonly summary: { readonly total: number; readonly queued: number; readonly running: number; readonly done: number; readonly dead: number }
  readonly items: readonly JobSummary[]
}

interface GovernanceViewProps {
  readonly t: T
  /** 可逆操作的 toast 控制器：忘记单侧后弹带「撤销」按钮的提示。 */
  readonly toast: ToastController
  readonly scope: 'user' | 'project' | 'shared'
  /** 项目宫殿选择器（宿主仍在传；scope=project 时由 useQuery 的缓存键自动并入，不进路径/依赖）。 */
  readonly project: string | null
  readonly reloadTick: number
  readonly onChanged: () => void
}

interface GovernanceAction {
  readonly action: 'dismiss' | 'forget-loser'
  readonly firstId: string
  readonly secondId: string
  readonly loserId?: string
}

export function GovernanceView({ t, scope, toast, reloadTick, onChanged }: GovernanceViewProps): ReactElement {
  // 取数迁 useQuery（0.13.25）：去重/缓存/SWR/超时内建；reloadTick 走 rev 重载信号，
  // 路径里不再拼 tick（tick 不进缓存键）；project 选择器由缓存键自动并入，不进依赖。
  const gov = useQuery<GovernanceList>(`governance?scope=${scope}&limit=50`, {
    rev: reloadTick,
    isEmpty: list => list.items.length === 0,
    keepPreviousData: true,
  })
  const jobs = useQuery<JobsList>('jobs?limit=20')
  // 「忘记这条」走可逆操作：单击立即执行，撤销 = 对同一条调 restore（toast 里给入口）。
  const ops = useReversibleOps({ t, toast, onChanged })
  const [busy, setBusy] = useState<string | null>(null)
  const [failedAction, setFailedAction] = useState<string | null>(null)
  const items = gov.data?.items ?? []
  /** 服务器侧总数：超过本页条数时如实显示「显示 N / 共 M」（U8），不做分页。 */
  const total = gov.data?.total ?? null

  const act = (body: GovernanceAction, key: string): void => {
    if (busy !== null) return
    setBusy(key)
    setFailedAction(null)
    api('governance', {
      method: 'POST',
      body: JSON.stringify({ ...body, scope }),
    })
      .then(() => { gov.refetch(); jobs.refetch(); onChanged() })
      .catch((actionError: unknown) => {
        setFailedAction(actionError instanceof Error ? actionError.message : String(actionError))
      })
      .finally(() => setBusy(null))
  }

  /**
   * 一侧记忆的卡片：正文、身份与「闭馆此条」。
   * 闭馆按钮长在它要闭的那条记忆上——两个同名按钮并排时，人无法知道点的是哪一侧。
   * 正文按 token 与对侧做差异（diffPair）：独有的词用朱砂 / 青瓷 mark 标出来，先看差异再决定。
   */
  const side = (row: GovernanceSide, against: GovernanceSide, tone: 'a' | 'b'): ReactElement => {
    const segments = diffPair(row.content, against.content)[tone]
    return (
    <div className={tone === 'a' ? `${styles.govSide} ${styles.govSideA}` : `${styles.govSide} ${styles.govSideB}`}>
      <span className={roomPillClass(row.kind)}>{kindLabel(t, row.kind)}</span>
      <p>{segments.map((seg, index) => seg.kind === 'change' && /[\p{L}\p{N}]/u.test(seg.text)
        ? <mark key={index} className={styles.govMark}>{seg.text}</mark>
        : <Fragment key={index}>{seg.text}</Fragment>)}</p>
      <IdentityBadge memoryId={row.memoryId} memoryLabel={t('governanceStableId')} />
      {/* 撤销代替确认：单击立即闭馆，误点后用 toast 里的「撤销」救回。
          矛盾列表不用手动 refetch：ops 完成即 onChanged → 面板 rev 信号重取；再调一次会把在途的那条取消掉重发。 */}
      <button type="button" className={styles.govSideAction ?? ''} disabled={ops.busy || busy !== null}
        title={t('governanceForgetConfirm')}
        onClick={() => { void ops.forget([{ id: row.id, scope }]).then(() => { jobs.refetch() }) }}>
        {t('governanceForgetSide')}
      </button>
    </div>
    )
  }

  return (
    <div>
      {/* 硬失败（没数据可显示）：错误码词典统一的人话块 + 重试。 */}
      {gov.kind === 'error' && <FailureNotice t={t} failure={gov.error} onRetry={gov.refetch} />}
      {gov.kind !== 'error' && (
        <>
          <div className={styles.sectionHead}>
            <h4 className={styles.sectionTitle}>{t('governanceTitle')}</h4>
            <span className={styles.sectionHint}>{t('governanceHint')}</span>
          </div>
          <div className={styles.toolbarRow}>
            {/* 服务器给了 total 且大于本页条数时显示「显示 N / 共 M」，否则保持原计数（U8）。 */}
            <span className={styles.toolbarCount}>{total !== null && total > items.length
              ? t('listShowingTotal', { shown: items.length, total })
              : t('governanceCount', { n: items.length })}</span>
            {jobs.data !== undefined && (
              <span className={styles.toolbarCount}>
                {t('attentionJobsQueued', { n: jobs.data.summary.queued })}
                {jobs.data.summary.dead > 0 ? ` · ${t('attentionJobsDead', { n: jobs.data.summary.dead })}` : ''}
              </span>
            )}
            {/* 软失败：后台刷新失败但旧数据还在——照常显示，加一行不阻塞的提示。 */}
            {((gov.error !== undefined && gov.data !== undefined) || (jobs.error !== undefined && jobs.data !== undefined)) && (
              <span className={styles.sectionHint}>{t('queryStaleHint')}</span>
            )}
          </div>
          {/* 加载与空态分开：数据没回来不画「没有待处置矛盾」（U2）。 */}
          {gov.kind === 'empty' && <EmptyState title={t('governanceEmpty')} />}
          {gov.kind === 'loading' && <div className={styles.expandLoading}>{t('loading')}</div>}
          <div className={styles.govList}>
            {items.map(pair => {
              const pairKey = `${String(pair.first.id)}:${String(pair.second.id)}`
              return (
                <article key={pairKey} className={styles.govCard}>
                  <div className={styles.govSides}>
                    {side(pair.first, pair.second, 'a')}
                    {side(pair.second, pair.first, 'b')}
                  </div>
                  <div className={styles.govActions}>
                    <button type="button" className={styles.button}
                      disabled={ops.busy || busy !== null}
                      onClick={() => { act({ action: 'dismiss', firstId: pair.first.id, secondId: pair.second.id }, `${pairKey}:dismiss`) }}>
                      {t('governanceDismiss')}
                    </button>
                    <span className={styles.sectionHint}>{t('governanceDismissHint')}</span>
                  </div>
                </article>
              )
            })}
          </div>
          {failedAction !== null && (
            <div className={styles.expandLoading}>{t('governanceActionFailed')}: {failedAction}</div>
          )}
        </>
      )}
    </div>
  )
}
