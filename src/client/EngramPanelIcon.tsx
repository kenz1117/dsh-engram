import type { ReactElement } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/** 插件侧栏、面板标题与空态共用，颜色跟随所在界面的前景色。 */
export function LayerMark({ size }: { size: number | string }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="m16 1 15 8-15 8L1 9z" />
      <path d="m1 13 15 8 15-8v4l-15 8-15-8z" opacity=".75" />
      <path d="m1 20 15 8 15-8v3.5l-15 8-15-8z" opacity=".5" />
    </svg>
  )
}

export function EngramPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactElement {
  return <LayerMark size={size} />
}
