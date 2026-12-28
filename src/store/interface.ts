/**
 * EngramStore：存储 Provider 的可替换接口（capability seam 的 Provider 角色）。
 * scope 分库由调用方持有多个实例（user 与 project 各一）。
 * @module @kenz1117/dsh-engram/store/interface
 */

import type {
  DecayOptions, EngramEdgeType, EngramKind, EngramScope, EngramStatus, EntityDetail, EntityId, EntityListFilter,
  EntityListResult, EntityMention, EntityRecord, EpisodeTimelineQuery, EpisodeTimelineResult, ExportData,
  FactListFilter, FactListResult, FactRecord, FactWriteInput,
  ForgettingTombstone, ForgottenAuditRow, ImportOptions, ImportPreview, ImportResult,
  InjectionSnapshot, InjectionSnapshotFilter, InjectionSnapshotHead, InjectionSnapshotInput, ListFilter, ListResult,
  MemoryEdge, MemoryId, MemoryOutcome, MemoryRecord, ObservationId, ObservationListFilter, ObservationRecord,
  ObservationWriteInput, OperationLogRow, ProfileBlock, ProfileBlockVersion,
  ReviewGrade, ReviewView, SearchQuery, SearchResult, Slot, StoreStats, TimelineQuery, UpdateInput, WriteInput,
} from '../types.ts'

/** 一个房间的占用状态（slotCountsByRoom 的行）。 */
export interface RoomState {
  /** 已占用桩位数（forgotten 除外——软删即刻腾位）。 */
  readonly count: number
  /** 当前最大桩位序号（含空桩，决定下一个分配的序号）。 */
  readonly maxIndex: number
}

/** 门牌快照行：房间名 + caption（门牌评分的唯一性/差异化上下文）。 */
export interface PlacardRow {
  readonly room: string | null
  readonly caption: string
}

/** 固定巡游路线的一站。 */
export interface RouteStop {
  readonly position: number
  readonly id: MemoryId
}

/**
 * Строка, которой переписывается вектор.
 *
 * Таблица и поле вектора — из объявления схемы, а не из кода: у `nodes` это
 * `embedding`, у `observations` своё имя, и знать его здесь незачем.
 */
export interface VectorTarget {
  readonly table: string
  readonly vector: string
  readonly id: string
  readonly embedding: Float32Array
}

/** 走廊图轻量节点（只取渲染所需字段，不读 embedding BLOB 等重列）。 */
export interface CorridorNode {
  readonly id: MemoryId
  readonly scope: EngramScope
  readonly kind: EngramKind
  readonly status: EngramStatus
  readonly importance: number
  readonly confidence: number
  /** 至多 40 字符的标题摘要（超长加省略号）。 */
  readonly title: string
}

/** 走廊图子图查询参数。 */
export interface CorridorGraphOptions {
  readonly statuses: readonly EngramStatus[]
  readonly limit: number
}

/** 走廊图子图查询结果（节点 + 双端均在节点集内的边 + 满足状态条件的总条数）。 */
export interface CorridorGraphData {
  readonly nodes: readonly CorridorNode[]
  readonly edges: readonly MemoryEdge[]
  readonly total: number
}

/** 存储接口。所有方法在库不可用时抛 EngramError。 */
export interface EngramStore {
  /** 追加一条 active 记忆，content 非空。 */
  write(input: WriteInput): Promise<MemoryRecord>
  /** 按 revision id 取条目（任意状态）；不存在返回 undefined。 */
  get(id: MemoryId): Promise<MemoryRecord | undefined>
  /** 按稳定逻辑身份取当前修订（active 优先，其次最新版）。 */
  getMemory(id: MemoryId): Promise<MemoryRecord | undefined>
  /**
   * 渐进式披露：按 id 批量拉取条目，保留输入顺序，去重；缺 id 静默跳过。
   * 用于 engram_examine 等「先看门牌号再选进几间」场景。
   */
  getMany(ids: readonly MemoryId[]): Promise<MemoryRecord[]>
  /**
   * 走廊：从 id 出发走 related/supersedes/contradicts 走廊边，depth 跳内返回
   * 全部可到的邻居记忆（不含起点本身，去重）。无邻居返回空数组。
   */
  neighbors(id: MemoryId, depth: number): Promise<MemoryRecord[]>
  /**
   * 混合检索（向量 + FTS5 + 一跳扩展）。读取保持读取：命中不改 confidence/accessCount/
   * lastAccessedAt，也不影响排序依据（0.12.0 起检索曝光不再冒充有效反馈——提权只来自
   * reportOutcome / reinforce 等真实反馈）。曝光另记一条 'search-exposure' 审计行：
   * 一次 search 一行，detail 含去重后的命中 id（排名序）与检索元数据（scopes/limit/
   * degraded/query 摘要），不含 query 原文与命中正文。
   * @param queryVector - 查询向量；undefined 表示嵌入不可用（结果 degraded）。
   */
  search(query: SearchQuery, queryVector: Float32Array | undefined): Promise<SearchResult>
  /** 时间线查询：缺省按 createdAt 倒序，order='tour' 时按固定巡游路线桩位顺序。 */
  timeline(query: TimelineQuery): Promise<MemoryRecord[]>
  /**
   * episode 情景记忆独立时间线：按日期范围/来源会话过滤 episode 条目并按会话分组；
   * query.around 指定时切换为时间邻近扩展（锚点不存在抛 EngramError(NOT_FOUND)）。
   */
  episodeTimeline(query: EpisodeTimelineQuery): Promise<EpisodeTimelineResult>
  /** 写入会话一句话摘要（upsert，摄取期会话循环结束处调用；op_log 记 'session-summary'）。 */
  setSessionSummary(sessionId: string, summary: string): Promise<void>
  /** 读取会话摘要；未生成过返回 undefined。 */
  getSessionSummary(sessionId: string): Promise<string | undefined>
  /** 持久化实际注入的最终包；返回完整快照。 */
  recordInjection(input: InjectionSnapshotInput): Promise<InjectionSnapshot>
  /** 注入历史轻量列表（新到旧），不读取完整正文。 */
  listInjections(filter: InjectionSnapshotFilter): Promise<readonly InjectionSnapshotHead[]>
  /** 注入历史总条数（与 listInjections 同一过滤口径，不受 limit 影响）。 */
  countInjections(filter: InjectionSnapshotFilter): Promise<number>
  /** 按 id 读取一次注入的完整最终包。 */
  getInjection(id: string): Promise<InjectionSnapshot | undefined>
  /** 清除时间戳早于 olderThanMs（绝对 epoch 毫秒）的注入快照；返回删除行数。 */
  pruneInjections(olderThanMs: number): Promise<number>
  /** 修正：旧条目转 archived，建立 supersedes 边（from=新，to=旧），返回新条目。 */
  update(input: UpdateInput): Promise<MemoryRecord>
  /** 软删（可恢复）。 */
  forget(id: MemoryId): Promise<MemoryRecord>
  /**
   * 闭馆仪式：与 forget 等价的软删，但要求留下墓志铭（闭馆三问答案）写入 op_log。
   * 墓志铭用于 engram_audit_forgotten 考古：事后能说清「为什么关 / 影响谁 / 还有用吗」。
   */
  forgetWithTombstone(id: MemoryId, tombstone: ForgettingTombstone): Promise<MemoryRecord>
  /** 闭馆考古视图：forgotten 条目 + 墓志铭（来自 op_log），按闭馆时间倒序。 */
  listForgottenWithTombs(limit: number): Promise<readonly ForgottenAuditRow[]>
  /** 回报使用效果（奖励信号）：success 提权 confidence+0.05，failure 降权 confidence-0.1（夹逼 0-1）；返回更新后条目，id 不存在返回 undefined。 */
  reportOutcome(id: MemoryId, outcome: MemoryOutcome): Promise<MemoryRecord | undefined>
  /** SM-2 复习答题：按回忆质量推进调度（间隔/ease/reps），返回更新后条目，id 不存在返回 undefined。 */
  scheduleReview(id: MemoryId, grade: ReviewGrade): Promise<MemoryRecord | undefined>
  /** 今日待回忆队列：active 且已到期的条目，按到期时间升序（最逾期在前）。 */
  dueReviews(now: number, limit: number): Promise<MemoryRecord[]>
  /** 各房间占用状态快照（排桩分配的输入）。 */
  slotCountsByRoom(): Promise<Record<string, RoomState>>
  /** 给条目钉桩位（房间 + 序号），记 op_log。 */
  assignSlot(id: MemoryId, slot: Slot): Promise<void>
  /**
   * 存量排桩：为全部 active 且未排桩的条目按 kind 分房、created_at 定序钉桩，
   * 并补登记巡游路线；幂等（只处理 slot_room 为空的行），返回排桩条数。
   * @param capacityNote - 开新房时的回调（调用方记 op_log 提醒人工命名）。
   */
  backfillSlots(capacityNote: (room: string) => void): Promise<number>
  /** 把条目追加到固定巡游路线末尾（位置只增，骨架长期复用）。 */
  routeAppend(id: MemoryId): Promise<void>
  /** 条目是否已在巡游路线上。 */
  routeHas(id: MemoryId): Promise<boolean>
  /** 固定巡游路线全程（按位置升序；已归档/遗忘的站点由渲染层跳过）。 */
  routeList(): Promise<RouteStop[]>
  /** 门牌快照：全库 active 条目的 (房间, caption) 列表（门牌评分上下文）。 */
  listPlacards(): Promise<PlacardRow[]>
  /** 画像 curated block 当前态；该 scope 从未编辑过返回 undefined。 */
  getProfileBlock(scope: EngramScope): Promise<ProfileBlock | undefined>
  /**
   * 写入画像 curated block（乐观锁）：expectedVersion 与当前版本一致才写入并产生
   * 新版本（版本链追加，回滚与编辑同构）；expectedVersion 为 undefined 仅允许首次创建。
   * @throws EngramError(code=VERSION_CONFLICT) 版本不匹配（并发编辑）或库已有 block 而未带版本。
   */
  saveProfileBlock(scope: EngramScope, expectedVersion: number | undefined, content: string, source: ProfileBlockVersion['source']): Promise<ProfileBlock>
  /** 画像 block 版本历史（按版本号倒序，最多 limit 条）。 */
  listProfileBlockVersions(scope: EngramScope, limit: number): Promise<ProfileBlockVersion[]>
  /** 取某一版本的画像 block 内容（rollback 数据源）；不存在返回 undefined。 */
  getProfileBlockVersion(scope: EngramScope, version: number): Promise<ProfileBlockVersion | undefined>
  /** 从 archived/forgotten 恢复为 active。 */
  restore(id: MemoryId): Promise<MemoryRecord>
  /** 画像注入/蒸馏取材：指定 scope 的 active 条目按 importance、confidence 倒序取前 n。 */
  topActive(scope: EngramScope, n: number): Promise<MemoryRecord[]>
  /** 管理列表：按 scope/status/kind/子串过滤的分页视图（含全部状态），附总数。 */
  list(filter: ListFilter): Promise<ListResult>
  /** 审计视图：条目 + supersedes/contradicts/related 邻居 + 修订历史 + 最近操作日志。 */
  review(id: MemoryId): Promise<ReviewView | undefined>
  /** 最近操作日志（全库，时间倒序；管理面板活动视图用）。 */
  recentOps(limit: number): Promise<OperationLogRow[]>
  /** 窗口内各 op 的计数（SQL GROUP BY，不物化明细行——遥测面板的量级安全闸）。 */
  countOps(sinceMs: number): Promise<Record<string, number>>
  /**
   * 窗口内指定 op 的按日计数（热力日历用）。返回 utcDay = `at / 86400000` 的整数
   * UTC 天序号——本地日界由调用方折算（UTC 正午法，对夏令时 stable）。
   */
  countOpsByDay(sinceMs: number, untilMs: number, ops: readonly string[]): Promise<ReadonlyArray<{ readonly utcDay: number; readonly count: number }>>
  /**
   * 保留窗口外的操作日志清除（keepOps 中的状态型 op 永久保留）。返回删除行数。
   * 只 DELETE 不 VACUUM：文件大小交给手动清理（clearLog）负责，自动清理不背 I/O 峰值。
   */
  pruneOps(olderThanMs: number, keepOps: readonly string[]): Promise<number>
  /** 全库统计。 */
  stats(): Promise<StoreStats>
  /**
   * 走廊图子图读取（不物化整库，不读 embedding BLOB 或 entities 表）：
   * 按 status 过滤、以 importance * confidence 降序取前 limit 条轻量节点，
   * 并仅查询双端均落在该节点集内的边，同时返回满足状态条件的总条数。
   */
  corridorGraph(options: CorridorGraphOptions): Promise<CorridorGraphData>
  /** 全库导出（任意状态条目 + 全部边），数据可携带。 */
  exportAll(): Promise<ExportData>
  /**
   * 导入预览：对导出数据逐条分类（不写库）。分类规则：id 已存在且内容全等 → duplicate；
   * id 已存在但内容不同 → conflict；id 空闲但内容与库内某条全等 → duplicate；
   * 其余 → new。边按「端点 ∈ 库内 ∪ 导入集」计悬挂数；实体按 id 计新建/合并数。
   */
  importPreview(data: ExportData): Promise<ImportPreview>
  /**
   * 导入：写库版 importPreview 的分类规则。new 直接导入（保留导出侧 id 与全部字段，向量置空）；
   * duplicate 默认跳过（keepDuplicates=true 且 id 空闲时放行）；conflict 一律跳过并计数。
   * 边只连双端可落地的（幂等 upsert），悬挂边丢弃计数；实体按 id 合并（别名并集）。
   * 全程单事务，op_log 记一条 'import' BATCH。
   */
  importData(data: ExportData, options?: ImportOptions): Promise<ImportResult>
  /** 已有向量的维度；空库或无法提供此信息的实现为 undefined。写入端仍须校验。 */
  readonly embeddingDimension?: number | undefined
  /**
   * 批量回填既有条目的向量（导入后补嵌入、存量修复共用原语）。
   * 只更新已存在行；返回实际更新条数。
   */
  attachEmbeddings(entries: readonly { readonly id: MemoryId; readonly embedding: Float32Array }[]): Promise<number>
  /**
   * 按 id 批量读存储向量（注入端折叠用，#55）；id 取稳定逻辑身份（memoryId），缺向量
   * 或条目缺位时静默缺位（不进结果 Map）。读取保持读取：不影响 confidence/accessCount/
   * lastAccessedAt，也不记操作日志。
   */
  vectorsFor(ids: readonly MemoryId[]): Promise<ReadonlyMap<MemoryId, Float32Array>>
  /**
   * Переписать векторы в таблицах объявления схемы (`registry/schema.json`): перевод
   * базы на другую модель и ремонт записей без вектора — одна и та же операция, потому
   * что обе меняют ровно поле вектора у названных строк.
   *
   * Имена таблицы и поля приходят из объявления, а не из кода: добавит автор таблицу —
   * она попадёт сюда без правки этого метода. Пишется тем же соединением, что и всё
   * остальное: у базы один писатель в процессе.
   * @param targets - строки с готовыми векторами; id не проверяется на существование.
   * @returns сколько строк действительно обновлено.
   */
  rewriteVectors(targets: readonly VectorTarget[]): Promise<number>
  /** 衰减：满足条件的 active 条目转 archived，返回归档数量。 */
  decay(options: DecayOptions): Promise<number>
  /** 矛盾候选：与给定向量余弦 ≥ 0.88 的同库 active 条目（调用方裁决后用 linkEdge 建边）。 */
  findContradictions(embedding: Float32Array, limit?: number): Promise<MemoryRecord[]>
  /** 治理队列：双侧仍 active 的 contradicts 边，按建边时间倒序。 */
  listContradictions(limit: number): Promise<readonly {
    readonly first: MemoryRecord
    readonly second: MemoryRecord
    readonly createdAt: number
  }[]>
  /**
   * 处置一条矛盾边。dismiss = 改判为 related；forget-loser = 闭馆 loser。
   * 两个 id 必须确实由同一条 contradicts 边连接；否则 NOT_FOUND。
   */
  resolveContradiction(input: {
    readonly firstId: MemoryId
    readonly secondId: MemoryId
    readonly action: 'dismiss' | 'forget-loser'
    readonly loserId?: MemoryId
  }): Promise<{ readonly dismissed: boolean; readonly forgotten?: MemoryRecord }>
  /** 建立一条关系边（幂等）。 */
  linkEdge(from: MemoryId, to: MemoryId, type: EngramEdgeType): Promise<void>
  /** 最近邻：同库 active（user/project 行）中与给定向量余弦最高的条目及相似度；空库或无向量条目返回 undefined。 */
  nearestNeighbor(embedding: Float32Array): Promise<{ record: MemoryRecord; similarity: number } | undefined>
  /**
   * 并入强化：新内容被判为既有条目的复述（写入四态的 MERGE）时调用——accessCount+1、
   * confidence+0.05、刷新最近访问（真实反馈，与检索曝光无关），并记一条 write-merge
   * 审计行（detail 为调用方给的 JSON 说明）。
   * @returns 强化后的条目；id 不存在返回 undefined。
   */
  reinforce(id: MemoryId, note: string): Promise<MemoryRecord | undefined>
  /** 蒸馏写入原语：单事务内写新条目、归档全部旧条目并逐条建立 supersedes 边。 */
  supersedeMany(input: WriteInput, oldIds: readonly MemoryId[]): Promise<MemoryRecord>
  /**
   * 实体消解：提及按归一化名（trim + 压缩空白 + 小写）与既有实体的 name/aliases 精确
   * 匹配，未命中新建；返回与提及同序的实体列表。第一版不做相似度合并。
   */
  resolveEntities(mentions: readonly EntityMention[]): Promise<readonly EntityRecord[]>
  /** 关联记忆与实体（幂等；id 不校验存在性——调用方只传 resolveEntities 的产出）。 */
  linkNodeEntities(nodeId: MemoryId, entityIds: readonly EntityId[]): Promise<void>
  /** 批量取各记忆关联的实体；无关联的记忆不出现在结果 Map 中。 */
  entitiesOfNodes(nodeIds: readonly MemoryId[]): Promise<ReadonlyMap<MemoryId, readonly EntityRecord[]>>
  /** 实体词典分页列表（updated_at 倒序），memoryCount 只统计 active 关联。 */
  listEntities(filter: EntityListFilter): Promise<EntityListResult>
  /** 实体详情：实体 + 关联 active 记忆（创建时间倒序，至多 memoryLimit 条）；id 不存在返回 undefined。 */
  entityDetail(id: EntityId, memoryLimit: number): Promise<EntityDetail | undefined>
  /**
   * 批量写入事实（schema v11）：每条独立落库。输入声明 replaces 且目标事实存在时，
   * 目标置 invalid_at = now 并回指 replaced_by = 新事实 id（软失效，历史链保留）；
   * replaces 指向不存在的 id 时按无取代写入（不失败——摄取/工具路径的引用可能过期）。
   * 不校验 entityId 存在性（调用方只传 resolveEntities 的产出）。
   */
  writeFacts(inputs: readonly FactWriteInput[]): Promise<readonly FactRecord[]>
  /** 事实链查询：按实体取事实；asOf 时点过滤，includeInvalid 展开全链（valid_at 倒序，附总数）。 */
  factsOfEntity(filter: FactListFilter): Promise<FactListResult>
  /**
   * 新建巩固信念（observation，schema v12）：sourceIds 至少 1 条；初始 status=active，
   * proofCount=源去重数，created/updated/lastValidated 均取当前时刻。不校验源记忆存在性
   * （调用方只传取材集产出的 id）。
   */
  createObservation(input: ObservationWriteInput): Promise<ObservationRecord>
  /**
   * 细化既有信念：belief 替换为新表述，sourceIds 与旧证据并集去重、proofCount 重算，
   * status 回 active、updated/lastValidated 刷新；embedding 给定时替换。
   * id 不存在返回 undefined。
   */
  refineObservation(id: ObservationId, belief: string, addSourceIds: readonly MemoryId[], embedding?: Float32Array): Promise<ObservationRecord | undefined>
  /** 标记待复核：status 置 stale（有未纳入的近邻新证据），时间戳不动；id 不存在返回 undefined。 */
  markObservationStale(id: ObservationId): Promise<ObservationRecord | undefined>
  /** 复核维持：status 回 active 并刷新 lastValidated（证据仍成立、表述不变）；id 不存在返回 undefined。 */
  confirmObservation(id: ObservationId): Promise<ObservationRecord | undefined>
  /** 复核否定：status 置 refuted（不再注入，保留证据链供审计）；id 不存在返回 undefined。 */
  refuteObservation(id: ObservationId): Promise<ObservationRecord | undefined>
  /** 信念列表：可按状态过滤；排序 proof_count 倒序、updated_at 倒序（强证据、新近巩固在前）。 */
  listObservations(filter: ObservationListFilter): Promise<readonly ObservationRecord[]>
  /**
   * 信念近邻：同库 active/stale 信念中与给定向量余弦最高者及相似度；空库、无向量信念
   * 或嵌入不可用返回 undefined。refuted 信念不参与归并。
   */
  nearestObservation(embedding: Float32Array): Promise<{ record: ObservationRecord; similarity: number } | undefined>
  /**
   * 写入一条结构化审计记录（辅助 LLM 请求等，不进会话日志——下游插件禁止写未知事件类型）。
   * 返回该行的 seq（op_log 的自增主键）：它是「操作发生的严格先后」的凭据——
   * 同一毫秒里的两条操作，时间戳分不出先后，seq 分得出。
   */
  audit(op: string, targetId: string, detail: string | null): Promise<number>
  /**
   * 统计 seq 大于给定值的操作计数（按 op 分组）。
   * 闭馆整理的「自上轮以来有没有变更」判定用它：边界是 seq 而不是时间戳，
   * 因此整理自己写下的那些行（seq 更小）不会被算成「外部变更」。
   */
  countOpsSince(seq: number): Promise<Record<string, number>>
  /** 某个 op 最近一行的 seq；没有则 undefined。 */
  latestAuditSeq(op: string): Promise<number | undefined>
  /**
   * 写 `meta` 键（upsert）。同一键只有一个当前值，重复写即覆盖。
   * 用于「这库站在哪个模型上」这类基底事实——它们不属于记忆，不该进 op_log；
   * 读由只读核查（registry/base-census.ts）直连完成，不经仓储，避免为看一眼就打开并迁移别人的库。
   */
  writeMeta(key: string, value: string): Promise<void>
  /** 幂等键查重：op_log 中是否已存在指定 op+detail 的记录；可选按 target_id 精确过滤或排除。 */
  hasAudit(op: string, detail: string, options?: { readonly target?: string; readonly excludeTarget?: string }): Promise<boolean>
  /** 列出指定 op 的全部 detail（按写入顺序；pending 队列枚举用）。 */
  listAuditDetails(op: string): Promise<string[]>
  /** 清除指定 op+detail 的全部记录（pending 队列出队）。 */
  clearAudit(op: string, detail: string): Promise<void>
  /**
   * Журнал дворца: сколько строк в op_log и сколько занимает их текст.
   *
   * Журнал наш собственный (таблица в базе дворца, а не файл журнала хост-сессии),
   * поэтому панель показывает его путь и размер, и у него есть кнопка очистки.
   */
  logSize(): Promise<{ rows: number; bytes: number }>
  /**
   * Очистить журнал: удалить все строки op_log, кроме перечисленных опов.
   *
   * Перечисленные — не журнал, а состояние (ключи повторной загрузки и очереди): их
   * удаление заставило бы загрузчик заново перерабатывать уже обработанные ходы.
   * После удаления база по возможности сжимается — иначе файл остался бы прежнего размера.
   *
   * `vacuumed` — состоялся ли VACUUM (его делаем только когда что-то удалили);
   * `checkpointed` — состоялся ли TRUNCATE-checkpoint, который возвращает
   * освобождённые страницы в главный файл и обнуляет WAL (без него сумма
   * db+wal+shm на диске не падает, а в WAL-режиме даже растёт).
   */
  clearLog(keepOps: readonly string[]): Promise<{ deleted: number; vacuumed: boolean; checkpointed: boolean }>
  /** 物理清除本库全部数据（节点、边、FTS、操作日志）。 */
  purge(): Promise<void>
  /** 关闭数据库句柄。 */
  close(): Promise<void>
}
