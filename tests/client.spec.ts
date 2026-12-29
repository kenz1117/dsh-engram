import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// 直导两个零 react 依赖的模块：client 层测试从 0 起步的第一步（审计批次 3）。
// 词典/插值行为与请求出口都不经组件渲染即可验证。
import { ApiError, api, onProjectResolved, setProjectHealHandler, setActiveProjectSelector, setProjectResolving, toQueryFailure } from '../src/client/rpc.ts'
import { makeT, ruPluralForm } from '../src/client/translate.ts'
import { en, ru, zh } from '../src/client/locales/index.ts'

const REPLAY_KEYS = [
  'workfaceReplay', 'pageHeaderReplaySubtitle', 'replayFilterLabel', 'replayFilterPlaceholder', 'replayCount',
  'replayEmpty', 'replayFailed', 'replayOpen', 'replayClose', 'replayPacketTitle', 'replayMetaTitle',
  'replayExactNote', 'replaySession', 'replayHash', 'replayMemories', 'replayCurated', 'replayCompactions', 'replaySize',
] as const

const SHELL_KEYS = [
  'navWorkfaces', 'workfaceToday', 'workfaceRecall', 'workfaceMemory', 'workfaceGovernance',
  'workfaceReplay', 'workfaceSystem',
  // 二级导航与各工作面的副标题：0.13 把十个旧 tab 折进六个工作面后，视图名与说明各归其位。
  'memoryRecords', 'memoryTimeline', 'memoryEntities', 'memoryAtlas',
  'governanceConflicts', 'governanceBeliefs',
  'pageHeaderLibrarySubtitle', 'pageHeaderCorridorSubtitle', 'pageHeaderEpisodesSubtitle',
  'pageHeaderEntitiesSubtitle', 'pageHeaderBeliefsSubtitle', 'pageHeaderGovernanceSubtitle',
  'pageHeaderRecallSubtitle', 'pageHeaderTodaySubtitle',
  'pageHeaderSystemSubtitle', 'pageHeaderRuntimeSubtitle', 'pageHeaderStorageSubtitle',
  'pageHeaderModelsSubtitle', 'pageHeaderLogSubtitle', 'pageHeaderBackfillSubtitle',
  'pageHeaderJevSubtitle',
  'systemRuntime', 'systemStorage', 'systemModels',
  'systemVersionPlugin', 'systemVersionClient', 'systemVersionOk', 'systemVersionDiff',
  'systemJobsTitle', 'systemJobsUnavailable', 'systemJobsQueued', 'systemJobsRunning',
  'systemJobsDone', 'systemJobsDead', 'systemJobAttempts', 'systemJobError', 'systemJobEmpty',
  'systemStorageTotal', 'systemStorageActive', 'systemStorageArchived',
  'systemStorageForgotten', 'systemStorageOpLog', 'systemStorageLogSize', 'systemStorageLogPath',
  'systemModelStatus', 'systemModelNone',
  'identityStable', 'identityRevision', 'identityRevisionNote',
] as const

const ATTENTION_KEYS = [
  'kpiExposures', 'attentionFailed', 'attentionJobsDead',
  'attentionJobsQueued', 'attentionJobsUnavailable',
] as const

const GOVERNANCE_KEYS = [
  'benchInspect', 'governanceTitle', 'governanceHint', 'governanceCount', 'governanceEmpty',
  'governanceDismiss', 'governanceForgetSide', 'governanceForgetConfirm', 'governanceDismissHint',
  'governanceActionFailed', 'governanceStableId',
] as const

/** 0.13.24 止血批新增的面板文案键：旧版本库清单、批量失败、修复轨迹本地化等。 */
const STOPGAP_KEYS = [
  'baseStateOutdated', 'baseOutdatedNote', 'baseUpgradeNow', 'baseUpgrading', 'baseUpgraded',
  'baseProblemSchemaNewer', 'palaceVectorAttention', 'batchFailedSome', 'listShowingTotal',
  'dictBackConfirm', 'exportWorking', 'heroDeltaWindow', 'spiralRadiusLegend',
  'repairStepLabel', 'repairStepConvert', 'repairStepSeconds', 'repairStepError',
  'repairStepFailedCount', 'repairStepNothing',
] as const

/** B2 0.13.26 错误码词典的全部 64 个新键：与 describeFailure.ts 的映射一一对应。 */
const FAILURE_DICT_KEYS = [
  'errTimeoutTitle', 'errTimeoutHint', 'errNetworkTitle', 'errNetworkHint',
  'errUnexpectedTitle', 'errUnexpectedHint', 'errServerTitle', 'errServerHint',
  'errRejectedTitle', 'errRejectedHint', 'errUnknownTitle', 'errUnknownHint',
  'errHttp404Title', 'errHttp404Hint', 'errHttp409Title', 'errHttp409Hint',
  'errHttp413Title', 'errHttp413Hint', 'errBadInputTitle', 'errBadInputHint',
  'errNotFoundTitle', 'errNotFoundHint', 'errEmptyContentTitle', 'errEmptyContentHint',
  'errEmptyEntityNameTitle', 'errEmptyEntityNameHint', 'errJobInvalidTitle', 'errJobInvalidHint',
  'errJobNotFoundTitle', 'errJobNotFoundHint', 'errJobOwnerMismatchTitle', 'errJobOwnerMismatchHint',
  'errJobNotRunningTitle', 'errJobNotRunningHint', 'errJobLeaseExpiredTitle', 'errJobLeaseExpiredHint',
  'errJobCorruptTitle', 'errJobCorruptHint', 'errVersionConflictTitle', 'errVersionConflictHint',
  'errVectorTargetBadNameTitle', 'errVectorTargetBadNameHint',
  'errEmbedderInvalidVectorTitle', 'errEmbedderInvalidVectorHint',
  'errEmbedderDimensionMismatchTitle', 'errEmbedderDimensionMismatchHint',
  'errEmbedderRemoteFailedTitle', 'errEmbedderRemoteFailedHint',
  'errEmbedderDownloadFailedTitle', 'errEmbedderDownloadFailedHint',
  'errEmbedderModelUnresolvedTitle', 'errEmbedderModelUnresolvedHint',
  'errSchemaIncompatibleTitle', 'errSchemaIncompatibleHint',
  'errLlmEmptyOutputTitle', 'errLlmEmptyOutputHint',
  'errLanguageGuideMissingTitle', 'errLanguageGuideMissingHint',
  'errDictFillTooManyTitle', 'errDictFillTooManyHint',
  'errDictFillNoRouteTitle', 'errDictFillNoRouteHint',
  'errDictFillEmptyTitle', 'errDictFillEmptyHint',
] as const

describe('0.13.24 stop-gap locale parity', () => {
  it('止血批新增的 19 个文案键在 zh/en/ru 三语齐备且非空', () => {
    for (const key of STOPGAP_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })
})

describe('context replay locale parity', () => {
  it('回放工作面的 18 个文案键在 zh/en/ru 三语齐备', () => {
    for (const key of REPLAY_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })

  it('0.13 shell 的 7 个文案键在 zh/en/ru 三语齐备', () => {
    for (const key of SHELL_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })

  it('Today 真实待办与曝光指标的 7 个文案键三语齐备', () => {
    for (const key of ATTENTION_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })

  it('治理工作面的 10 个文案键在 zh/en/ru 三语齐备', () => {
    for (const key of GOVERNANCE_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })
})

describe('ruPluralForm（俄语复数三段式选择）', () => {
  it('1 / 21 / 101 → one；2-4 / 22-24 → few；其余 → many', () => {
    expect(ruPluralForm(1)).toBe(0)
    expect(ruPluralForm(21)).toBe(0)
    expect(ruPluralForm(101)).toBe(0)
    expect(ruPluralForm(2)).toBe(1)
    expect(ruPluralForm(4)).toBe(1)
    expect(ruPluralForm(22)).toBe(1)
    expect(ruPluralForm(24)).toBe(1)
    expect(ruPluralForm(5)).toBe(2)
    expect(ruPluralForm(11)).toBe(2)
    expect(ruPluralForm(12)).toBe(2)
    expect(ruPluralForm(25)).toBe(2)
    expect(ruPluralForm(0)).toBe(2)
  })
})

describe('makeT（面板级合成 t）', () => {
  it('{param} 插值；缺参保留原样', () => {
    const t = makeT('zh')
    const out = t('loadFailed' as never, { msg: 'HTTP 502' }) as unknown as string
    expect(out).toContain('HTTP 502')
    // 缺参：占位符不被吞掉，方便排查。
    expect(t('loadFailed' as never)).toContain('{msg}')
  })

  it('ru 复数键按 n 选段：1 分钟 / 2 分钟 / 5 分钟 三种词形', () => {
    const t = makeT('ru')
    expect(t('timeMinutesAgo' as never, { n: 1 })).toContain('минуту назад')
    expect(t('timeMinutesAgo' as never, { n: 2 })).toContain('минуты назад')
    expect(t('timeMinutesAgo' as never, { n: 5 })).toContain('минут назад')
    expect(t('timeMinutesAgo' as never, { n: 21 })).toContain('минуту назад')
  })

  it('未知键回退键名本身（不抛错）', () => {
    expect(makeT('en')('no.such.key' as never)).toBe('no.such.key')
  })
})

describe('api()（唯一请求出口）', () => {
  beforeEach(() => {
    setActiveProjectSelector(null)
    setProjectHealHandler(null)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    setActiveProjectSelector(null)
    setProjectHealHandler(null)
  })

  const okResponse = (body: string, status = 200): Response => new Response(body, { status, headers: { 'content-type': 'application/json' } })

  it('2xx JSON 原样解析返回', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('{"ok":true,"value":7}')))
    await expect(api<{ ok: boolean; value: number }>('stats')).resolves.toEqual({ ok: true, value: 7 })
  })

  it('非 2xx 带 JSON error：抛 body.error 文案', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('{"error":"id required"}', 400)))
    await expect(api('stats')).rejects.toThrow('id required')
  })

  it('代理错误页（HTML）不再伪装成 Unexpected token <——审计批次1：先判 ok 再解析', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })))
    const error = await api('stats').then(() => undefined, (cause: Error) => cause)
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).toBe('HTTP 502')
  })

  it('2xx 空 body：显式报 HTTP 200 而非 SyntaxError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
    await expect(api('stats')).rejects.toThrow('HTTP 200')
  })

  it('project 选择器注入 GET：query 追加 project 参数', async () => {
    setActiveProjectSelector('project-demo.db')
    const fetchMock = vi.fn(async (_url: string) => okResponse('{}'))
    vi.stubGlobal('fetch', fetchMock)
    await api('stats?scope=project')
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/engram/stats?scope=project&project=project-demo.db')
  })

  it('project 作用域 POST：选择器写进 JSON body（带 content-type 缺省补齐）', async () => {
    setActiveProjectSelector('project-demo.db')
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => okResponse('{}'))
    vi.stubGlobal('fetch', fetchMock)
    await api('update', { method: 'POST', body: JSON.stringify({ id: 'a', scope: 'project' }) })
    const calledInit = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect((calledInit.headers as Headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(String(calledInit.body))).toEqual({ id: 'a', scope: 'project', project: 'project-demo.db' })
  })

  it('固定分库 404 unknown project：触发一次自愈后照常抛错', async () => {
    setActiveProjectSelector('project-dead.db')
    const heal = vi.fn()
    setProjectHealHandler(heal)
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('{"error":"unknown project"}', 404)))
    await expect(api('stats?scope=project')).rejects.toThrow('unknown project')
    expect(heal).toHaveBeenCalledTimes(1)
    // 跟随态（无选择器）的 404 不触发自愈。
    setActiveProjectSelector(null)
    await expect(api('stats')).rejects.toThrow('unknown project')
    expect(heal).toHaveBeenCalledTimes(1)
  })
})

describe('ApiError / onProjectResolved（0.13.25 请求层）', () => {
  const okResponse = (body: string, status = 200): Response => new Response(body, { status, headers: { 'content-type': 'application/json' } })

  beforeEach(() => {
    setActiveProjectSelector(null)
    setProjectHealHandler(null)
    setProjectResolving(false)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    setActiveProjectSelector(null)
    setProjectHealHandler(null)
    setProjectResolving(false)
  })

  it('非 2xx JSON body { error, code }：ApiError 带 name/message/status/code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('{"error":"id required","code":"E_ID"}', 404)))
    const cause = await api('stats').then(() => undefined, (error: unknown) => error)
    expect(cause).toBeInstanceOf(ApiError)
    expect((cause as ApiError).name).toBe('ApiError')
    expect((cause as ApiError).message).toBe('id required')
    expect((cause as ApiError).status).toBe(404)
    expect((cause as ApiError).code).toBe('E_ID')
  })

  it('非 JSON 错误页 502：message 保持 HTTP 502，code 回退 HTTP_502', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })))
    const cause = await api('stats').then(() => undefined, (error: unknown) => error)
    expect(cause).toBeInstanceOf(ApiError)
    expect((cause as ApiError).message).toBe('HTTP 502')
    expect((cause as ApiError).status).toBe(502)
    expect((cause as ApiError).code).toBe('HTTP_502')
  })

  it('2xx 空 body：显式 HTTP 200 且 code HTTP_200；成功路径不受影响（整体返回、不抛）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
    const cause = await api('stats').then(() => undefined, (error: unknown) => error)
    expect(cause).toBeInstanceOf(ApiError)
    expect((cause as ApiError).message).toBe('HTTP 200')
    expect((cause as ApiError).status).toBe(200)
    expect((cause as ApiError).code).toBe('HTTP_200')
    // 成功路径：body 里有 code 字段也原样作为数据返回，不走 ApiError
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('{"ok":true,"code":"E_IGNORED"}')))
    await expect(api('stats')).resolves.toEqual({ ok: true, code: 'E_IGNORED' })
  })

  it('onProjectResolved：只在 true→false 跳变各触发一次；退订后不再触发', () => {
    const first = vi.fn()
    const second = vi.fn()
    const unsubFirst = onProjectResolved(first)
    const unsubSecond = onProjectResolved(second)
    setProjectResolving(true)
    expect(first).not.toHaveBeenCalled()
    setProjectResolving(true)
    expect(first).not.toHaveBeenCalled()
    setProjectResolving(false)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    // false→false：不触发
    setProjectResolving(false)
    expect(first).toHaveBeenCalledTimes(1)
    // 退订后 true→false：不再触发；未退订的照常
    unsubFirst()
    setProjectResolving(true)
    setProjectResolving(false)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)
    unsubSecond()
  })
})

describe('failure dictionary locale parity（B2 0.13.26 错误码词典）', () => {
  it('错误码词典的 64 个新键在 zh/en/ru 三语齐备且非空', () => {
    for (const key of FAILURE_DICT_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })
})

describe('recall empty-state locale parity（B2 0.13.26 召回页空态教人）', () => {
  // 本包新增的召回页文案键：示例/最近查询两组小片的标题与操作、未命中提示、示例查询本体。
  const RECALL_STARTER_KEYS = [
    'recallExamplesTitle',
    'recallRecentTitle',
    'recallRecentClear',
    'recallNoHitHint',
    'recallExample1',
    'recallExample2',
    'recallExample3',
    'recallExample4',
  ] as const

  it('召回页空态的 8 个新增文案键在 zh/en/ru 三语齐备且非空', () => {
    for (const key of RECALL_STARTER_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })
})

describe('toQueryFailure（B2 0.13.26 统一失败块的输入归一）', () => {
  it('ApiError 带 status：code 用 body 的（缺省回退 HTTP_<status>），status 随行', () => {
    const withCode = toQueryFailure(new ApiError('unknown route', 404, 'NOT_FOUND'))
    expect(withCode).toEqual({ message: 'unknown route', code: 'NOT_FOUND', status: 404 })
    const fallback = toQueryFailure(new ApiError('HTTP 502', 502))
    expect(fallback).toEqual({ message: 'HTTP 502', code: 'HTTP_502', status: 502 })
  })

  it('ApiError 不带 status（理论边界）：只给 message 与 code，不带 status 字段', () => {
    // api() 的错误路径总会带 status；这里直接构造无 status 的实例验证降级分支。
    const failure = toQueryFailure(new ApiError('HTTP 0'))
    expect(failure).toEqual({ message: 'HTTP 0', code: 'HTTP_0' })
    expect('status' in failure).toBe(false)
  })

  it('普通 Error 与非 Error 值：按 NETWORK 归类，message 取原文', () => {
    expect(toQueryFailure(new Error('boom'))).toEqual({ message: 'boom', code: 'NETWORK' })
    expect(toQueryFailure('_str_')).toEqual({ message: '_str_', code: 'NETWORK' })
    expect(toQueryFailure(42)).toEqual({ message: '42', code: 'NETWORK' })
  })
})

describe('inbox locale parity（B2 0.13.26 待办收件箱 + 关于页签）', () => {
  // 本包新增的文案键：收件箱标题 / 摘要 / 四行的计数名称与说明 / 两个去向按钮，以及系统页「关于」。
  const INBOX_KEYS = [
    'inboxTitle', 'inboxNeedsYou', 'inboxEmpty',
    'inboxConflicts', 'inboxConflictsHint', 'inboxSuggestions', 'inboxSuggestionsHint',
    'inboxJobs', 'inboxJobsHint', 'inboxDue', 'inboxDueHint', 'inboxGo', 'inboxView',
    'sysSectionAbout',
  ] as const

  it('待办收件箱与「关于」的 14 个新增文案键在 zh/en/ru 三语齐备且非空', () => {
    for (const key of INBOX_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })
})

describe('copy pass locale parity（B2 0.13.26 文案落地 WP5b）', () => {
  // 本包新增的文案键：翻新清单区块头说明、记录页状态筛选说明、Toast 两个无障碍名、
  // 巡游焦点 tablist 名，以及关系图 <title> 补齐的两条关系类型标签。
  const COPY_PASS_KEYS = [
    'refurbHint',
    'statusFilterHint',
    'toastLabel',
    'toastDismiss',
    'tourFocusLabel',
    'relRefines',
    'relSupports',
  ] as const

  it('文案落地批的 7 个新增文案键在 zh/en/ru 三语齐备且非空', () => {
    for (const key of COPY_PASS_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })

  it('改写后的动作词不再出现旧隐喻（zh 词典抽查：忘记 / 恢复 / 启用 / 已归档 / 已忘记）', () => {
    expect(zh.forget).toBe('忘记')
    expect(zh.restore).toBe('恢复')
    expect(zh.statusActive).toBe('启用')
    expect(zh.statusArchived).toBe('已归档')
    expect(zh.statusForgotten).toBe('已忘记')
    expect(zh.opForget).toBe('忘记')
    expect(zh.hintForget).not.toContain('封门')
    expect(zh.hintStatusActive).not.toContain('对外开放')
    expect(zh.dueBadgeLabel).toContain('复习队列')
    expect(zh.dueBadgeLabel).not.toContain('陈展')
    expect(zh.spiralStatRadius).toBe('半径 = log(1 + 天数差)')
  })
})

describe('B3 0.13.27 locale parity（撤销 / 加载更多 / 键盘导航）', () => {
  // 本批新增的 15 个文案键：撤销条、加载更多与计数、复习队列空态、SVG 键盘操作的无障碍名。
  const B3_KEYS = [
    'undo', 'toastForgotOne', 'toastForgotMany', 'toastRestoredOne', 'toastRestoredMany', 'toastUndoFailed',
    'loadMoreCount', 'shownOfTotal', 'loadMoreCapHint', 'dueEmptyTitle', 'dueEmptyHint',
    'enterToOpen', 'enterToView', 'roomAria', 'corridorKeyboardHint',
  ] as const

  it('15 个新键在 zh/en/ru 三语齐备且非空', () => {
    for (const key of B3_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })

  it('带 {n} 的键在 zh 里都留了插值位；ru 的计数键按三段复数写', () => {
    for (const key of ['toastForgotMany', 'toastRestoredMany', 'loadMoreCount', 'roomAria'] as const) {
      expect(zh[key]).toContain('{n}')
      expect(ru[key]).toContain('{n}')
    }
    expect(ru.roomAria.split('|')).toHaveLength(3)
    expect(ru.toastForgotMany.split('|')).toHaveLength(3)
    expect(ru.toastRestoredMany.split('|')).toHaveLength(3)
  })
})

describe('manual consolidate locale parity（#99 手动整理入口）', () => {
  // 按钮标签 / 进行中 / 悬停说明 + 三种结局提示，全部三语齐备且非空。
  const CONSOLIDATE_KEYS = [
    'consolidateRun',
    'consolidateRunning',
    'consolidateHint',
    'consolidateDone',
    'consolidateNoChange',
    'consolidateBusy',
  ] as const

  it('手动整理的 6 个新增文案键在 zh/en/ru 三语齐备且非空', () => {
    for (const key of CONSOLIDATE_KEYS) {
      expect(zh[key], `zh:${key}`).toBeTruthy()
      expect(en[key], `en:${key}`).toBeTruthy()
      expect(ru[key], `ru:${key}`).toBeTruthy()
    }
  })

  it('consolidateDone 的四个插值位三语都留全了', () => {
    for (const dict of [zh, en, ru]) {
      for (const slot of ['{merged}', '{archived}', '{skipped}', '{ms}']) {
        expect(dict.consolidateDone).toContain(slot)
      }
    }
  })
})
