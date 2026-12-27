/**
 * 统一失败提示（B2 0.13.26 错误码词典）：失败码经 describeFailure 翻成人话——
 * title（加粗）说出了什么事，hint 一行说下一步，detail 弱化小字保留服务端原文
 * （可换行不截断，诊断用）。有 onRetry 时给一个「重试」按钮。根元素 role="alert"。
 * @module @kenz1117/dsh-engram/client/ui/FailureNotice
 */

import type { ReactElement } from 'react'
import styles from './ui.module.css'
import { describeFailure } from '../query/describeFailure.ts'
import type { QueryFailure } from '../query/core.ts'
import type { T } from './panel-kit.tsx'

/** 四个视图共用的失败块：传 failure（QueryFailure）与可选 onRetry；没有失败渲染 null。 */
export function FailureNotice({ t, failure, onRetry }: {
  readonly t: T
  readonly failure: QueryFailure | undefined
  readonly onRetry?: (() => void) | undefined
}): ReactElement | null {
  const text = describeFailure(failure, t)
  if (text === null) return null
  return (
    <div className={styles.failureNotice} role="alert">
      <b className={styles.failureTitle}>{text.title}</b>
      <span className={styles.failureHint}>{text.hint}</span>
      {text.detail !== null && text.detail !== '' && (
        <span className={styles.failureDetail}>{text.detail}</span>
      )}
      {onRetry !== undefined && (
        <button type="button" className={styles.failureRetry} onClick={onRetry}>{t('retry')}</button>
      )}
    </div>
  )
}
