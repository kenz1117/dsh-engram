import type { ReactElement, ReactNode } from 'react'
import { useDialogFocus } from './useDialogFocus.ts'
import styles from './ui.module.css'

interface DialogProps {
  readonly title: string
  readonly closeLabel: string
  readonly onClose: () => void
  readonly children: ReactNode
}

export function Dialog({ title, closeLabel, onClose, children }: DialogProps): ReactElement {
  // 由父级条件挂载：挂着即 open。移焦 / Tab 循环 / Esc / opener 归还都在 hook 里。
  const surfaceRef = useDialogFocus(true, onClose)
  return (
    <div className={styles.dialogScrim}>
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label={title}
        ref={surfaceRef} onClick={event => { event.stopPropagation() }}>
        <header className={styles.dialogHead}>
          <h3 className={styles.dialogTitle}>{title}</h3>
          <button type="button" className={styles.dialogClose} aria-label={closeLabel}
            onClick={onClose}>×</button>
        </header>
        <div className={styles.dialogBody}>{children}</div>
      </div>
    </div>
  )
}
