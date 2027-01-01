/**
 * 待办收件箱（B2 0.13.26 总览改版）：总览右栏最上面的四行待办——矛盾、整理建议、
 * 失败任务、到期复习。数据全部来自既有取数（本组件不发请求），派生规则在
 * inboxModel.ts（零 React，可单测）：计数未知（加载中 / 该分部失败）照样出行显示
 * 「…」、按钮禁用；到期复习是 agent 自动处理的队列（#61），不用警示色。
 * @module @kenz1117/dsh-engram/client/views/InboxCard
 */

import type { ReactElement } from 'react'
import styles from '../panel.module.css'
import type { T } from '../ui/panel-kit.tsx'
import { deriveInboxRows, needsYouCount } from './inboxModel.ts'
import type { InboxRow } from './inboxModel.ts'

/** 行 id → 计数名称的词典键（带 {n}）：矛盾「{n} 组矛盾」等。 */
const LABEL_KEY: Readonly<Record<InboxRow['id'], Parameters<T>[0]>> = {
  conflicts: 'inboxConflicts',
  suggestions: 'inboxSuggestions',
  jobs: 'inboxJobs',
  due: 'inboxDue',
}

/** 行 id → 中间说明的词典键。 */
const HINT_KEY: Readonly<Record<InboxRow['id'], Parameters<T>[0]>> = {
  conflicts: 'inboxConflictsHint',
  suggestions: 'inboxSuggestionsHint',
  jobs: 'inboxJobsHint',
  due: 'inboxDueHint',
}

/** 行 id → 计数为 0 时的简短说法：这一行只报平安，不带说明与按钮。 */
const NONE_KEY: Readonly<Record<InboxRow['id'], Parameters<T>[0]>> = {
  conflicts: 'inboxConflictsNone',
  suggestions: 'inboxSuggestionsNone',
  jobs: 'inboxJobsNone',
  due: 'inboxDue',
}

/** 收件箱的四条输入与四个去向；数据由 EngramSection 从既有取数派生后传入。 */
export function InboxCard({
  t, governanceTotal, suggestionCount, deadJobs, jobsUnavailable, dueCount,
  onOpenConflicts, onOpenSuggestions, onOpenJobs, onOpenDue,
}: {
  readonly t: T
  readonly governanceTotal: number | null
  readonly suggestionCount: number | null
  readonly deadJobs: number | null
  readonly jobsUnavailable: boolean
  readonly dueCount: number
  readonly onOpenConflicts: () => void
  readonly onOpenSuggestions: () => void
  readonly onOpenJobs: () => void
  readonly onOpenDue: () => void
}): ReactElement {
  const rows = deriveInboxRows({ governanceTotal, suggestionCount, deadJobs, jobsUnavailable, dueCount })
  const needsYou = needsYouCount(rows)
  /** 行 id → 去向：点「去处理 / 查看」落在哪（失败任务行只在队列可用时出行，去向总在）。 */
  const open: Readonly<Record<InboxRow['id'], () => void>> = {
    conflicts: onOpenConflicts, suggestions: onOpenSuggestions, jobs: onOpenJobs, due: onOpenDue,
  }
  return (
    <section className={styles.inbox}>
      <div className={styles.inboxHead}>
        <h4 className={styles.inboxTitle}>
          <svg viewBox="0 0 24 24" className={styles.brandIcon} aria-hidden="true">
            <path d="M3 13l4-9h10l4 9v6H3zM3 13h5l2 3h4l2-3h5" />
          </svg>
          {t('inboxTitle')}
        </h4>
        <span className={styles.inboxSummary}>{needsYou > 0 ? t('inboxNeedsYou', { n: needsYou }) : t('inboxEmpty')}</span>
      </div>
      <ul className={styles.inboxList}>
        {rows.map(row => row.count === 0 ? (
          // 计数为 0：一行弱化的「没有××」，不解释、不给按钮——「0 组矛盾 … 去处理」读起来像有事要做。
          <li key={row.id} className={`${styles.inboxRow} ${styles.inboxRowDone}`}>
            <span className={styles.inboxNone}>{t(NONE_KEY[row.id])}</span>
          </li>
        ) : (
          <li key={row.id} className={styles.inboxRow}>
            <span className={row.tone === 'warn'
              ? `${styles.inboxCount} ${styles.inboxWarn}`
              : row.tone === 'error' ? `${styles.inboxCount} ${styles.inboxError}` : styles.inboxCount}>
              {row.count === null ? '…' : t(LABEL_KEY[row.id], { n: row.count })}
            </span>
            <span className={styles.inboxHint}>{t(HINT_KEY[row.id])}</span>
            <button type="button" className={styles.inboxGo} disabled={row.count === null}
              onClick={open[row.id]}>
              {row.id === 'due' ? t('inboxView') : t('inboxGo')}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
