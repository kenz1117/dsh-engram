/**
 * 项目宫殿「跟随」解析的纯函数层（#74）：跟随哪个会话、该会话落在哪个分库。
 * 零 react 依赖——解析规则在 client 测试里直接可测，不必拉起组件树。
 *
 * 背景（#74）：engram 面板占住主列时，宿主侧栏会同时清掉 `current` 与主列持有
 * （侧栏代码 `panelActive ? void 0 : <主列持有行>`），旧的「current / 主列持有」
 * 两级判定在面板里必然落空，跟随就静默掉回进程目录宫殿（几乎总是空库），
 * 看起来像所有记忆都丢了。现在的解析链是四级：
 * 主列持有 → `current` → 面板记忆（createCurrentSessionMemory 从插件装载起记录）→ 最近活动的真实会话。
 * @module @kenz1117/dsh-engram/client/follow
 */

/** 宿主会话清单里的一行（只取跟随解析需要的字段；宿主行允许缺键）。 */
export interface SessionRowLike {
  readonly id: string
  /** 会话工作目录（老宿主可能不给）。 */
  readonly cwd?: string | undefined
  /** 最近活动时间（ms）；缺或非数值的行不参与「最近会话」兜底。 */
  readonly updatedAt?: number | undefined
  /** 空会话（新建未对话）：不参与「最近会话」兜底。 */
  readonly blank?: boolean | undefined
  /** `'subagent'` 的行是子代理会话：不参与「最近会话」兜底。 */
  readonly origin?: string | undefined
  /** 宿主对各表面的持有计数；`mainView > 0` = 主列正显示该会话（与侧栏同一判定）。 */
  readonly retainedBy?: { readonly mainView?: number | undefined } | undefined
}

/** 宿主会话清单快照的窄视图（`sessions.list.getSnapshot()`；旧宿主只有 current/byId）。 */
export interface SessionListLike {
  readonly current?: string | undefined
  /** 宿主新版本给出的行序；缺席时以 byId 的键序为准。 */
  readonly ids?: readonly string[] | undefined
  readonly byId?: Readonly<Record<string, SessionRowLike>> | undefined
}

/** 服务缺席时的空订阅（保持 useSyncExternalStore 的 subscribe 席位形状一致）。 */
function noopUnsubscribe(): void { /* 无订阅可退 */ }

/**
 * 订阅宿主快照（useSyncExternalStore 的 subscribe 席位）。
 * 契约上返回退订函数；个别实现若返回 void，则退化为「不卸载」而不是抛错。
 */
export function subscribeSnapshot<T>(
  source: { readonly getSnapshot: () => T; readonly subscribe: (listener: () => void) => unknown } | undefined,
  onChange: () => void,
): () => void {
  if (source === undefined) return noopUnsubscribe
  const off = source.subscribe(onChange)
  // 个别宿主实现返回 void：退化为「不卸载」；返回 unknown 是为绕开 void 联合的歧义（biome）。
  return typeof off === 'function' ? (off as () => void) : noopUnsubscribe
}

/**
 * 清单的行序列：宿主给出 `ids` 时按 ids 的顺序从 byId 取行（缺行跳过），
 * 否则按 byId 的键序（Object.values）。两处消费者（pickFollowSession、
 * 会话记忆）共用同一份行序，保证「第一行」的含义一致。
 */
export function rowsOfList(list: SessionListLike | null | undefined): readonly SessionRowLike[] {
  const byId = list?.byId
  const ids = list?.ids
  if (ids !== undefined) {
    const rows: SessionRowLike[] = []
    for (const id of ids) {
      const row = byId?.[id]
      if (row !== undefined) rows.push(row)
    }
    return rows
  }
  return byId === undefined ? [] : Object.values(byId)
}

/**
 * 当前主列会话 id（记录用）：首个主列持有行（`retainedBy.mainView > 0`）的 id，
 * 否则非空的 `current`；都给不出时 null。会话记忆（createCurrentSessionMemory）按它的结果覆盖
 * 记忆盒——只覆盖非空 id，从不清空（面板打开期间宿主会把线索清光，见模块注）。
 */
export function currentSessionIdOf(snapshot: SessionListLike | null | undefined): string | null {
  const main = rowsOfList(snapshot).find(row => (row.retainedBy?.mainView ?? 0) > 0)
  if (main !== undefined) return main.id
  const current = snapshot?.current
  return typeof current === 'string' && current !== '' ? current : null
}

/** 按 id 在 byId 里找行；找不到时给 `{ id }` 最小占位（旧宿主没有 byId，只有 id 可用）。 */
function rowByIdOrStub(byId: Readonly<Record<string, SessionRowLike>> | undefined, id: string): SessionRowLike {
  return byId?.[id] ?? { id }
}

/** 记忆的会话是否已不在清单里：清单非空且不含该 id 才算（空清单可能只是还没加载完）。 */
function sessionGone(byId: Readonly<Record<string, SessionRowLike>> | undefined, id: string): boolean {
  return byId !== undefined && Object.keys(byId).length > 0 && byId[id] === undefined
}

/**
 * 「跟随」该看哪个会话。四级解析，前面的赢：
 * 1. 主列仍持有的会话（`retainedBy.mainView > 0`）——与侧栏同一判定；
 * 2. 宿主标记的当前会话 `list.current`（旧宿主没有 byId 时的唯一线索）；
 * 3. 面板记忆的会话 id（createCurrentSessionMemory 从插件装载起记录，见 currentSessionIdOf）；
 * 4. 最近活动的真实会话：跳过空会话（blank）与子代理（origin = 'subagent')，
 *    在有数值 updatedAt 的行里取最大（并列取先出现的）。
 * #74：面板占住主列期间 1、2 会被宿主清掉，正是 3、4 存在的理由。
 * @param list - 宿主会话清单快照（服务缺席 / 尚未到过快照时 null）。
 * @param remembered - 面板记忆的会话 id（没有则 null）。
 * @returns 命中的会话行（全部落空时 undefined）。
 */
export function pickFollowSession(
  list: SessionListLike | null | undefined,
  remembered: string | null | undefined,
): SessionRowLike | undefined {
  const byId = list?.byId
  // 1. 主列持有中的会话
  const main = rowsOfList(list).find(row => (row.retainedBy?.mainView ?? 0) > 0)
  if (main !== undefined) return main
  // 2. 宿主标记的当前会话（空串不算线索）
  const current = list?.current
  if (typeof current === 'string' && current !== '') return rowByIdOrStub(byId, current)
  // 3. 面板记忆的会话（查找规则与 current 相同）。清单已到齐却不含它 = 会话已被删除：
  //    不再抱着一个对不上任何宫殿的 id，落下去找最近活动的会话（清单为空 = 尚在加载，照旧用占位行）。
  if (typeof remembered === 'string' && remembered !== '' && !sessionGone(byId, remembered)) {
    return rowByIdOrStub(byId, remembered)
  }
  // 4. 最近活动的真实会话兜底
  let best: SessionRowLike | undefined
  let bestAt = Number.NEGATIVE_INFINITY
  for (const row of rowsOfList(list)) {
    if (row.blank === true || row.origin === 'subagent') continue
    if (typeof row.updatedAt !== 'number') continue
    if (row.updatedAt > bestAt) {
      best = row
      bestAt = row.updatedAt
    }
  }
  return best
}

/** 路径比较键：统一分隔符、去尾斜杠、小写（GUI 与 host 的路径书写可能不一致，Windows 大小写不敏感）。 */
export function pathKey(path: string): string {
  return path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

/**
 * 跟随会话 → 项目宫殿分库。匹配顺序：
 * (a) 会话归属的宿主工作区（`sessionIds` 含会话 id）→ 先按 `workspaceId` 找分库，
 *     对不上再按工作区路径找（路径匹配经 pathKey 归一）；
 * (b) 会话不归属任何工作区时，用会话 `cwd` 非空串按路径找；
 * (c) 都对不上 → undefined（调用方再退到 host 清单的 recent / 进程默认库）。
 * @param palaces - host 项目宫殿清单（GET /api/engram/workspaces 的 items；可为 null）。
 * @param workspaces - 宿主工作区清单（服务缺席时 undefined）。
 * @param session - 跟随解析出的会话行（解析不出时 undefined）。
 */
export function matchSessionPalace<T extends {
  readonly workspaceId?: string | null
  readonly path: string | null
  readonly dbName: string
}>(
  palaces: readonly T[] | null | undefined,
  workspaces: readonly { readonly workspaceId: string; readonly path: string; readonly sessionIds: readonly string[] }[] | undefined,
  session: SessionRowLike | undefined,
): T | undefined {
  if (palaces === undefined || palaces === null) return undefined
  const owner = session === undefined
    ? undefined
    : workspaces?.find(workspace => workspace.sessionIds.includes(session.id))
  if (owner !== undefined) {
    const registered = palaces.find(palace => palace.workspaceId !== null && palace.workspaceId === owner.workspaceId)
    if (registered !== undefined) return registered
    const key = pathKey(owner.path)
    const byPath = palaces.find(palace => typeof palace.path === 'string' && pathKey(palace.path) === key)
    if (byPath !== undefined) return byPath
  }
  // (b) 归属工作区（或它对应的分库）对不上时，退会话 cwd 按路径匹配。
  const cwd = session?.cwd
  if (typeof cwd === 'string' && cwd !== '') {
    const key = pathKey(cwd)
    return palaces.find(palace => typeof palace.path === 'string' && pathKey(palace.path) === key)
  }
  return undefined
}

/** 会话服务缺席时的重试节奏：每 1s 一次，至多 60 次（约 1 分钟）——只兜「宿主晚挂载」，不兜「永不挂载」。 */
const SESSION_ATTACH_RETRY_MS = 1000
const SESSION_ATTACH_RETRY_MAX = 60

/** 会话记忆的回忆函数；`.dispose()` 清定时器并退订（挂宿主 ctx.effect 生命周期）。 */
export type SessionRecall = (() => string | null) & { readonly dispose: () => void }

/** createCurrentSessionMemory 只用到会话服务的 list 快照源。 */
export type SessionListSource = { readonly list: { readonly getSnapshot: () => SessionListLike; readonly subscribe: (listener: () => void) => unknown } } | undefined

/**
 * 面板记忆的「最近主列会话」（#74）：从**插件装载**起订阅宿主会话清单并持续记录，
 * 而不是等面板挂载才看——engram 面板占住主列时，宿主侧栏会同时清掉 `current`
 * 与主列持有（`panelActive ? void 0 : <主列持有行>`），那时再看已经太迟。
 * 记录规则见 currentSessionIdOf（主列持有行 → 非空 current）；只覆盖非空 id，
 * **从不清空**——宿主清光线索后，这里就是 pickFollowSession 的第 3 级。
 * 放在本模块（零 react 依赖）是为了能用假定时器直接单测。
 * @param source - 取宿主会话服务的 getter（服务可能在本插件之后才挂载：缺席时每 1s 重试，至多 60 次）。
 * @returns 回忆函数（没记住任何会话时 null）；`.dispose()` 清定时器并退订。
 */
export function createCurrentSessionMemory(source: () => SessionListSource): SessionRecall {
  let remembered: string | null = null
  let unsubscribe: (() => void) | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let retries = 0
  let stopped = false

  /** 只覆盖非空 id：宿主把线索清空（面板占主列）时记忆盒必须保持原值。 */
  const record = (snapshot: SessionListLike | null | undefined): void => {
    const id = currentSessionIdOf(snapshot)
    if (id !== null) remembered = id
  }

  const attach = (): void => {
    if (stopped) return
    const sessions = source()
    if (sessions === undefined) {
      if (retries >= SESSION_ATTACH_RETRY_MAX) return
      retries += 1
      timer = setTimeout(attach, SESSION_ATTACH_RETRY_MS)
      // 只有 Node 计时器有 unref：重试不该拖住宿主进程退出。
      const handle = timer as { unref?: () => void }
      if (typeof handle.unref === 'function') handle.unref()
      return
    }
    // 到手即记一次（订阅只管之后的快照），再长期跟随清单变化。
    record(sessions.list.getSnapshot())
    const off = sessions.list.subscribe(() => { record(sessions.list.getSnapshot()) })
    // 个别宿主实现返回 void：按「不可退订」处理（与 subscribeSnapshot 同一约定）。
    unsubscribe = typeof off === 'function' ? (off as () => void) : null
  }
  attach()

  const recall = (): string | null => remembered
  const dispose = (): void => {
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (unsubscribe !== null) {
      unsubscribe()
      unsubscribe = null
    }
  }
  return Object.assign(recall, { dispose })
}
