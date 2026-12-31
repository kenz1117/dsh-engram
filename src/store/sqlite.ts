/**
 * EngramStore 的 node:sqlite 实现：节点表 + 边表 + FTS5（unicode61 + 中文 2-gram 预切词）
 * + 操作日志，单调 SCHEMA_VERSION，打开时校验、不兼容拒绝加载（不写兼容 shim）。
 * 事务用手工 BEGIN/COMMIT——DatabaseSync.prototype.transaction 仅新引擎可用，
 * 本包声明兼容 node ^22.19。
 * @module @kenz1117/dsh-engram/store/sqlite
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { EngramError, EPISODE_PROXIMITY_MS_DEFAULT, EPISODE_TIMELINE_LIMIT_DEFAULT, asEntityId, asFactId, asMemoryId, asObservationId, normalizeEntityName } from '../types.ts'
import { assignSlot } from '../palace/slots.ts'
import { INITIAL_EASE, nextSchedule } from '../review/sm2.ts'
import { scorePlacard } from '../imagery/score.ts'
import { message } from '../i18n/messages.ts'
// 余弦相似度：store 检索与巩固聚类共享 src/vec.ts 的单一实现（维度不匹配告警一次）。
import { cosine, isDimensionMismatch } from '../vec.ts'
import type {
  DecayOptions, EngramEdgeType, EngramKind, EngramScope, EngramStatus, EntityDetail, EntityId, EntityListFilter,
  EntityListResult, EntityMention, EntityRecord, ExportData, FactListFilter, FactListResult,
  FactRecord, FactWriteInput, ForgettingTombstone, ForgottenAuditRow, ImageryLabel,
  ImportEntryClass, ImportOptions, ImportPreview, ImportResult,
  InjectionSnapshot, InjectionSnapshotFilter, InjectionSnapshotHead, InjectionSnapshotInput,
  ListFilter, ListResult, MemoryEdge, MemoryId, MemoryOutcome,
  MemoryRecord, ObservationId, ObservationListFilter, ObservationRecord, ObservationWriteInput,
  ProfileBlock, ProfileBlockVersion, ReviewGrade, ReviewView, SearchHit, SearchResult, Slot, StoreStats,
  TimelineQuery, UpdateInput, WriteInput,
  EpisodeTimelineQuery, EpisodeTimelineResult,
} from '../types.ts'
import type { CorridorGraphData, CorridorGraphOptions, CorridorNode, EngramStore, RoomState, VectorTarget } from './interface.ts'

/** 当前 schema 版本；结构性变更必须 +1。可空列与伴随表走增量迁移（见 openEngramStore 的迁移段）。
 *  v12→v13 是纯数据迁移（历史房名归一化），但同样借版本号作为「只跑一次」的开关。
 *  导出给面板链路（registry 的 schemaCurrent / base-upgrade 响应）作「插件当前版本」的单一事实源。 */
export const SCHEMA_VERSION = 15
/** 增量迁移表：key 为起始版本，value 为升到下一版本的 SQL（可多语句）。
 *  v2 → v3：nodes 补可空列 outcome（使用效果回报）。
 *  v3 → v4：新增 nodes_revisions 修订表（update 归档旧条目时的内容快照）。
 *  v4 → v5：nodes 补 imagery_json 列（意象铭牌：caption + sensoryTags + emotionalValence + provisional）。
 *  v5 → v6：桩位（slot_room/slot_index）、意象质量分（imagery_score）、SM-2 调度
 *   （next_review_at/ease_factor/interval_days/review_reps）+ 固定巡游路线表 tour_routes。
 *   全部可空或带默认值，存量条目零搬运；排桩由 backfillSlots 幂等补齐。
 *  v6 → v7：画像 curated block 两表（profile_blocks 当前态 + profile_block_versions
 *   追加式版本链）。scope 作主键，每 scope 至多一个 block；版本链只增不改，rollback 数据源。
 *  v7 → v8：episode 情景时间线两个专用索引（kind+created_at 日期范围扫描、
 *   source_session_id+created_at 会话过滤）。列自 v1 就存在，纯索引迁移，零数据搬运。
 *  v8 → v9：会话摘要表 session_summaries（摄取期 LLM 生成的一句话会话摘要，
 *   组头展示用；与 nodes 无外键，会话 id 仅作逻辑关联）。
 *  v9 → v10：实体层两表——entities 实体词典（name/kind/aliases）与 node_entities
 *   记忆↔实体关联。实体随来源记忆所在 scope 分库；两表均无外键，删除记忆不级联
 *   （关联残留由查询侧 join status 过滤，见 listEntities 的 orphan 统计）。
 *  v10 → v11：facts 事实表——摄取/工具期抽取的一句话事实，挂在实体上（entity_id
 *   引用同库 entities.id，无外键）。valid_at/invalid_at 时间窗 + replaced_by 软失效
 *   链：新事实可声明取代旧事实（旧事实置 invalid_at 并回指 replaced_by），历史链
 *   保留可审计；asOf 查询按时间窗过滤（见 factsOfEntity）。
 *  v11 → v12：observations 巩固信念表——辅助 LLM 从多条原始记忆巩固出的一句话信念，
 *   sources_json 证据 id 列表 + proof_count 证据数（去重并集持续累积），status 三态
 *   active/stale/refuted 支持新鲜度复核；embedding 支持近邻归并（同主题并入同一条而非
 *   重复新增）。与 nodes 无外键（源记忆可被归档/遗忘，证据链只保留 id 引用）。
 *  v12 → v13：历史房名归一化——0.8.12 及更早把**显示名**写进 slot_room（「事实厅」），
 *   语言中立 id 启用后同一逻辑房会裂成两间（容量 9 变 18、tour_routes 按 room 断开）。
 *   升级时一次性改写为 id，含扩建房（「事实厅-2」→「fact-2」）；已经是 id 的库零行改动，
 *   SQL 自身幂等。手动脚本 scripts/migrate-room-ids.mjs 保留为兜底。
 *  v13 → v14：injection_snapshots 持久化实际注入的最终包；列表只取 head，正文按 id 读取。
 *  v14 → v15：稳定逻辑身份 memory_id——nodes.id 保留为 revision id；存量行 memory_id=id，
 *   update 继承旧 memory_id，修订表补 memory_id 使同一逻辑身份的完整修订链可查。 */
const MIGRATIONS: Readonly<Record<string, string>> = {
  '2': 'ALTER TABLE nodes ADD COLUMN outcome TEXT',
  '3': `CREATE TABLE IF NOT EXISTS nodes_revisions (
    node_id TEXT NOT NULL, content TEXT NOT NULL, kind TEXT NOT NULL,
    importance REAL NOT NULL, superseded_at INTEGER NOT NULL);`,
  '4': 'ALTER TABLE nodes ADD COLUMN imagery_json TEXT',
  '5': `ALTER TABLE nodes ADD COLUMN slot_room TEXT;
    ALTER TABLE nodes ADD COLUMN slot_index INTEGER;
    ALTER TABLE nodes ADD COLUMN imagery_score REAL;
    ALTER TABLE nodes ADD COLUMN next_review_at INTEGER;
    ALTER TABLE nodes ADD COLUMN ease_factor REAL;
    ALTER TABLE nodes ADD COLUMN interval_days REAL;
    ALTER TABLE nodes ADD COLUMN review_reps INTEGER DEFAULT 0;
    CREATE TABLE IF NOT EXISTS tour_routes (
      position INTEGER PRIMARY KEY, node_id TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS nodes_slot ON nodes (slot_room, slot_index);
    CREATE INDEX IF NOT EXISTS nodes_review_due ON nodes (next_review_at);`,
  '6': `CREATE TABLE IF NOT EXISTS profile_blocks (
    scope TEXT PRIMARY KEY, content TEXT NOT NULL, version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS profile_block_versions (
      scope TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL,
      source TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (scope, version));`,
  '7': `CREATE INDEX IF NOT EXISTS nodes_kind_created ON nodes (kind, created_at);
    CREATE INDEX IF NOT EXISTS nodes_session_created ON nodes (source_session_id, created_at);`,
  '8': `CREATE TABLE IF NOT EXISTS session_summaries (
    session_id TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at INTEGER NOT NULL);`,
  '9': `CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS node_entities (
      node_id TEXT NOT NULL, entity_id TEXT NOT NULL,
      PRIMARY KEY (node_id, entity_id));
    CREATE INDEX IF NOT EXISTS entities_name ON entities (name);
    CREATE INDEX IF NOT EXISTS node_entities_entity ON node_entities (entity_id);`,
  '10': `CREATE TABLE IF NOT EXISTS facts (
    id TEXT PRIMARY KEY, entity_id TEXT NOT NULL, content TEXT NOT NULL,
    valid_at INTEGER NOT NULL, invalid_at INTEGER, replaced_by TEXT,
    source_node_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS facts_entity ON facts (entity_id);`,
  '11': `CREATE TABLE IF NOT EXISTS observations (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, belief TEXT NOT NULL, status TEXT NOT NULL,
    sources_json TEXT NOT NULL, proof_count INTEGER NOT NULL, embedding BLOB,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_validated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS observations_status ON observations (status, proof_count, updated_at);`,
  // 数据迁移而非结构迁移：只改已有行，列与索引早在 v6 就位。前缀替换即可——
  // 房名只会出现在 slot_room 开头，扩建后缀是「-<n>」，不会在串内二次命中。
  '12': `UPDATE nodes SET slot_room = replace(slot_room, '事实厅', 'fact') WHERE slot_room LIKE '事实厅%';
    UPDATE nodes SET slot_room = replace(slot_room, '偏好阁', 'preference') WHERE slot_room LIKE '偏好阁%';
    UPDATE nodes SET slot_room = replace(slot_room, '决策堂', 'decision') WHERE slot_room LIKE '决策堂%';
    UPDATE nodes SET slot_room = replace(slot_room, '往事廊', 'episode') WHERE slot_room LIKE '往事廊%';
    UPDATE nodes SET slot_room = replace(slot_room, '技法坊', 'skill') WHERE slot_room LIKE '技法坊%';`,
  '14': `ALTER TABLE nodes ADD COLUMN memory_id TEXT;
    UPDATE nodes SET memory_id = id WHERE memory_id IS NULL;
    ALTER TABLE nodes_revisions ADD COLUMN memory_id TEXT;
    UPDATE nodes_revisions SET memory_id = (
      SELECT nodes.memory_id FROM nodes WHERE nodes.id = nodes_revisions.node_id
    ) WHERE memory_id IS NULL;
    CREATE INDEX IF NOT EXISTS nodes_memory_created ON nodes (memory_id, created_at);`,
  '13': `CREATE TABLE IF NOT EXISTS injection_snapshots (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, packet_hash TEXT NOT NULL,
    packet TEXT NOT NULL, memory_ids_json TEXT NOT NULL, has_curated INTEGER NOT NULL,
    compaction_count INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS injection_session_created ON injection_snapshots (session_id, created_at);`,
}
/** RRF 融合常数：score = Σ 1/(K + rank)。 */
const RRF_K = 60
/** 向量道的语义门槛：低于该余弦的条目不参与排序。 */
const MIN_COSINE = 0.2
/** 矛盾候选门槛：近邻余弦达到该值即报告（由模型/用户裁决）。 */
const CONTRADICTION_COSINE = 0.88
/** 每道参与融合的候选上限。 */
const RANK_POOL = 64
/** 一跳扩展引入的邻居上限。 */
const EXPANSION_LIMIT = 32
/** 置信度增量：真实反馈专用——效果回报 success 与写入期 MERGE 并入强化（检索曝光不算反馈）。 */
const CONFIDENCE_BUMP = 0.05
/** 效果回报降权：failure 回报的置信度扣减（success 复用 CONFIDENCE_BUMP）。 */
const OUTCOME_PENALTY = 0.1
/** 审计视图返回的操作日志条数上限。 */
const REVIEW_LOG_LIMIT = 20

/** 节点表的行结构（snake_case 对应列名）。 */
interface NodeRow {
  id: string
  memory_id: string | null
  scope: string
  kind: string
  content: string
  importance: number
  confidence: number
  status: string
  created_at: number
  last_accessed_at: number
  access_count: number
  source_session_id: string | null
  source_round: number | null
  source_seq: number | null
  embedding: Uint8Array | null
  outcome: string | null
  imagery_json: string | null
  slot_room: string | null
  slot_index: number | null
  imagery_score: number | null
  next_review_at: number | null
  ease_factor: number | null
  interval_days: number | null
  review_reps: number | null
}

interface InjectionSnapshotRow {
  id: string
  session_id: string
  packet_hash: string
  memory_ids_json: string
  has_curated: number
  compaction_count: number
  packet_bytes: number
  created_at: number
}

interface InjectionSnapshotDetailRow extends InjectionSnapshotRow {
  packet: string
}

function rowToInjectionHead(row: InjectionSnapshotRow): InjectionSnapshotHead {
  let memoryIds: readonly MemoryId[] = []
  try {
    const parsed = JSON.parse(row.memory_ids_json) as unknown
    if (Array.isArray(parsed)) memoryIds = parsed.filter((id): id is string => typeof id === 'string').map(asMemoryId)
  } catch {
    // 损坏的辅助索引不阻断详情读取；packet 本身仍是事实源。
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    packetHash: row.packet_hash,
    memoryIds,
    hasCurated: row.has_curated === 1,
    compactionCount: row.compaction_count,
    packetBytes: row.packet_bytes,
    createdAt: row.created_at,
  }
}

/** 把意象铭牌序列化为 JSON（缺省序列化为 null，落库）。 */
function imageryToJson(imagery: ImageryLabel | undefined): string | null {
  if (imagery === undefined) return null
  return JSON.stringify({
    caption: imagery.caption,
    sensoryTags: [...imagery.sensoryTags],
    emotionalValence: imagery.emotionalValence,
    provisional: imagery.provisional,
  })
}

/** 从 JSON 反序列化意象铭牌；空串或解析失败返回 undefined（视作未铭刻）。 */
function jsonToImagery(raw: string | null): ImageryLabel | undefined {
  if (raw === null || raw === '') return undefined
  try {
    const parsed = JSON.parse(raw) as { caption?: unknown; sensoryTags?: unknown; emotionalValence?: unknown; provisional?: unknown }
    const caption = typeof parsed.caption === 'string' ? parsed.caption : null
    const sensory = Array.isArray(parsed.sensoryTags) ? parsed.sensoryTags.filter((s): s is string => typeof s === 'string') : []
    const emotionalValence = typeof parsed.emotionalValence === 'number' && Number.isFinite(parsed.emotionalValence)
      ? Math.min(1, Math.max(0, parsed.emotionalValence)) : 0
    const provisional = parsed.provisional === true
    return { caption, sensoryTags: sensory, emotionalValence, provisional }
  } catch {
    return undefined
  }
}

function rowToRecord(row: NodeRow): MemoryRecord {
  const imagery = jsonToImagery(row.imagery_json)
  const hasReviewState = row.next_review_at !== null || row.ease_factor !== null || row.interval_days !== null
  return {
    id: asMemoryId(row.id),
    memoryId: asMemoryId(row.memory_id ?? row.id),
    scope: row.scope as EngramScope,
    kind: row.kind as MemoryRecord['kind'],
    content: row.content,
    importance: row.importance,
    confidence: row.confidence,
    status: row.status as MemoryRecord['status'],
    ...(row.outcome === 'success' || row.outcome === 'failure' ? { outcome: row.outcome } : {}),
    createdAt: row.created_at,
    lastAccessedAt: row.last_accessed_at,
    accessCount: row.access_count,
    sourceSessionId: row.source_session_id,
    sourceRound: row.source_round,
    sourceSeq: row.source_seq,
    ...(imagery === undefined ? {} : { imagery }),
    ...(row.slot_room === null || row.slot_index === null ? {} : { slot: { room: row.slot_room, index: row.slot_index } }),
    ...(row.imagery_score === null ? {} : { imageryScore: row.imagery_score }),
    ...(hasReviewState ? {
      review: {
        nextReviewAt: row.next_review_at,
        easeFactor: row.ease_factor ?? INITIAL_EASE,
        intervalDays: row.interval_days ?? 0,
        reps: row.review_reps ?? 0,
      },
    } : {}),
  }
}

function blobToVec(blob: Uint8Array): Float32Array {
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength))
}

/**
 * 单位区间收口：NaN/∞/越界的 importance·confidence 一律拉回 [0,1]（非有限数取备用值）。
 * 工具层不做这道检查（engram_save 直收模型给的数，`typeof NaN === 'number'` 也通过），
 * 库层是最后一道闸——`importance: 42` 会永久霸榜 topActive，进 session-start 注入。
 */
function clampUnit(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback
}

/** 实体表的行结构（snake_case 对应列名）。 */
interface EntityRow {
  id: string
  name: string
  kind: string
  aliases_json: string
  created_at: number
  updated_at: number
}

function entityRowToRecord(row: EntityRow): EntityRecord {
  let aliases: string[] = []
  try {
    const parsed: unknown = JSON.parse(row.aliases_json)
    if (Array.isArray(parsed)) aliases = parsed.filter((a): a is string => typeof a === 'string')
  } catch {
    // aliases_json 由本模块写入（JSON.stringify 产物），损坏时按空别名处理即可继续检索。
  }
  return {
    id: asEntityId(row.id),
    name: row.name,
    kind: row.kind as EntityRecord['kind'],
    aliases,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** 事实表的行结构（snake_case 对应列名）。 */
interface FactRow {
  id: string
  entity_id: string
  content: string
  valid_at: number
  invalid_at: number | null
  replaced_by: string | null
  source_node_id: string | null
  created_at: number
  updated_at: number
}

function factRowToRecord(row: FactRow): FactRecord {
  return {
    id: asFactId(row.id),
    entityId: asEntityId(row.entity_id),
    content: row.content,
    validAt: row.valid_at,
    invalidAt: row.invalid_at,
    replacedBy: row.replaced_by === null ? null : asFactId(row.replaced_by),
    sourceNodeId: row.source_node_id === null ? null : asMemoryId(row.source_node_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** NaN 和无穷值会让余弦不可比。换模时可以改变维度，但仍需检查每个分量。 */
function guardFiniteVector(vector: Float32Array): void {
  for (let i = 0; i < vector.length; i += 1) {
    if (!Number.isFinite(vector[i]!)) {
      throw new EngramError('EMBEDDER_INVALID_VECTOR', message('store.embedderInvalidVector'))
    }
  }
}

function vecToBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
}

/** observations 表行结构（snake_case 对应列名）。 */
interface ObservationRow {
  id: string
  scope: string
  belief: string
  status: string
  sources_json: string
  proof_count: number
  embedding: Uint8Array | null
  created_at: number
  updated_at: number
  last_validated_at: number
}

/** 行 → ObservationRecord；sources_json 由本插件自写，解析失败按空证据兜底（不炸读侧）。 */
function observationRowToRecord(row: ObservationRow): ObservationRecord {
  let sourceIds: MemoryId[] = []
  try {
    const parsed: unknown = JSON.parse(row.sources_json)
    if (Array.isArray(parsed)) sourceIds = parsed.filter((item): item is string => typeof item === 'string').map(asMemoryId)
  } catch {
    sourceIds = []
  }
  return {
    id: asObservationId(row.id),
    scope: row.scope as ObservationRecord['scope'],
    belief: row.belief,
    status: row.status as ObservationRecord['status'],
    sourceIds,
    proofCount: row.proof_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastValidatedAt: row.last_validated_at,
  }
}

/**
 * 中文 2-gram + 西文词元切词：unicode61 把连续汉字当作单个 token，无法支撑短语检索，
 * 因此入库与查询前都把中文按两字窗口切开、西文按词保留，用空格分隔交给 FTS5。
 */
export function tokenizeForFts(text: string): string {
  const tokens: string[] = []
  for (const segment of text.split(/([a-zA-Z0-9_]+)/)) {
    if (segment === '') continue
    if (/^[a-zA-Z0-9_]+$/.test(segment)) {
      tokens.push(segment.toLowerCase())
      continue
    }
    const cjk = segment.replace(/\s+/gu, '')
    if (cjk.length === 1) {
      tokens.push(cjk)
    } else {
      for (let i = 0; i + 2 <= cjk.length; i++) tokens.push(cjk.slice(i, i + 2))
    }
  }
  return tokens.join(' ')
}

/** 把切词结果转成 FTS5 MATCH 表达式（每个词元双引号包裹，OR 连接）；无有效词元返回 undefined。 */
export function ftsMatchExpression(text: string): string | undefined {
  const tokens = tokenizeForFts(text).split(' ').filter(token => token !== '')
  if (tokens.length === 0) return undefined
  return tokens.map(token => `"${token.replaceAll('"', '""')}"`).join(' OR ')
}

/** 检索排序乘性 boost 参数（RRF 融合分之上逐条乘因子；权重 0 即该因子恒 1）。 */
export interface RankBoostOptions {
  /** recency 因子权重：`1 + w * max(0, 1 - daysSince(lastAccessedAt) / decayAfterDays)`。 */
  readonly recencyWeight: number
  /** proof 因子权重：`1 + w * log2(1 + accessCount)`。 */
  readonly proofWeight: number
  /** recency 因子的衰减窗口天数（与衰减调度共用同一配置值）。 */
  readonly decayAfterDays: number
}

/** 缺省不加 boost（测试与脚本直开库时保持旧排序行为）。 */
const NO_BOOST: RankBoostOptions = { recencyWeight: 0, proofWeight: 0, decayAfterDays: 30 }

/** 写入期自动化开关（产品决策在存储层落地，保证 save/批量/摄取/蒸馏四条写入路径行为一致）。 */
export interface StoreAutomation {
  /** 写入时自动排桩 + 登记巡游路线；缺省 true。 */
  readonly autoSlot: boolean
  /** 新记忆自动进入 SM-2 复习调度（初始 1 天后到期）；缺省 true。 */
  readonly reviewScheduling: boolean
}
/** 缺省全开（config 的默认值也在此处对齐）。 */
const DEFAULT_AUTOMATION: StoreAutomation = { autoSlot: true, reviewScheduling: true }

/**
 * 打开（必要时创建）一个 scope 分库。
 * @param path - SQLite 文件路径；目录不存在会自动创建（0o700）。
 * @param rankBoost - 排序 boost 参数；缺省不乘任何因子。
 * @param automation - 写入期自动化开关（自动排桩/初始排期）；缺省全开。
 * @returns 就绪的 EngramStore。
 * @throws EngramError(code=SCHEMA_INCOMPATIBLE) 当库的 schema 版本高于当前实现。
 */
export async function openEngramStore(path: string, rankBoost: RankBoostOptions = NO_BOOST, automation: StoreAutomation = DEFAULT_AUTOMATION): Promise<EngramStore> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  /** 手工事务：BEGIN/COMMIT/ROLLBACK（兼容 ^22.19 引擎范围）。 */
  const withTransaction = (fn: () => void, begin: 'BEGIN' | 'BEGIN IMMEDIATE' = 'BEGIN'): void => {
    db.exec(begin)
    try {
      fn()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  /**
   * 库中已有向量的维度（按浮点数个数计，不按字节）。
   *
   * 打开时读取，回填时若有跨连接提交则刷新。两张带向量的表一起读：记忆与信念彼此比较，任何一边对不上
   * 都会让语义检索失真。库里还没有向量时维度未知——由第一次写入定下来，在那之前
   * 没有可拒绝的东西。
   *
   * 维度取占多数的那一批，而不是任意一行：库里混进过别的模型的向量时（换过模型、
   * 从备份恢复过、旧模型的归档残留），任意一行会把整库的维度判给少数派，此后
   * 正常模型的写入全部被拒，而原因（少数几行异维数据）在错误里看不见。多数派
   * 保证「这库现在算谁的库」由库里的多数回答；少数派只是被晾在一边，不参与比较。
   * 表格平局时取较小的维度：写入被拒是响的，静默沿用大维度才是危险的。
   *
   * 长度不是 4 的倍数的 BLOB 跳过：那是损坏的行，按它定维会得到 153.25 这样的
   * 小数，此后每一次写入都被拒绝，而真正的原因（一行坏数据）却看不见。
   */
  const computeStoredDim = (): number | undefined => {
    const dims = db.prepare(`SELECT dim, COUNT(*) AS rows FROM (
      SELECT LENGTH(embedding) / ${Float32Array.BYTES_PER_ELEMENT} AS dim FROM nodes WHERE embedding IS NOT NULL AND LENGTH(embedding) % ${Float32Array.BYTES_PER_ELEMENT} = 0
      UNION ALL
      SELECT LENGTH(embedding) / ${Float32Array.BYTES_PER_ELEMENT} AS dim FROM observations WHERE embedding IS NOT NULL AND LENGTH(embedding) % ${Float32Array.BYTES_PER_ELEMENT} = 0
    ) GROUP BY dim ORDER BY rows DESC, dim ASC`).all() as unknown as { dim: number; rows: number }[]
    return dims.length === 0 ? undefined : dims[0]!.dim
  }
  let storedDim: number | undefined
  // 等待嵌入期间另一连接可能已换模或写入首条信念。data_version 只在别的连接提交时变化，
  // 版本未变就不必为每批预筛再扫两张表。先取版本再算维度，避免漏掉计算期间的提交。
  let dimensionVersion: number | undefined
  const currentDimension = (): number | undefined => {
    const version = Number(db.prepare('PRAGMA data_version').get()?.data_version)
    if (version !== dimensionVersion) {
      storedDim = computeStoredDim()
      dimensionVersion = version
    }
    return storedDim
  }
  try {
    // 审计 F15：全局 dbDir 被所有 DSH 进程共用，默认 rollback journal + 无 busy 等待时，
    // 并发写直接 SQLITE_BUSY（摄取/衰减/面板路由全可触发，24h 定时任务必然周期撞车）。
    // WAL 让读写不互斥；busy_timeout 给 5s 撞车缓冲；NORMAL 配 WAL 是官方推荐档。
    // 在 try 内：journal_mode 的 rollback→WAL 一次性转换撞上并发写也可能抛，句柄必须随失败释放。
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA busy_timeout = 5000;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY, memory_id TEXT, scope TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
      importance REAL NOT NULL, confidence REAL NOT NULL, status TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL, access_count INTEGER NOT NULL,
      source_session_id TEXT, source_round INTEGER, source_seq INTEGER, embedding BLOB, outcome TEXT,
      imagery_json TEXT,
      slot_room TEXT, slot_index INTEGER, imagery_score REAL,
      next_review_at INTEGER, ease_factor REAL, interval_days REAL,
      review_reps INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS edges (
      from_id TEXT NOT NULL, to_id TEXT NOT NULL, type TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (from_id, to_id, type));
    CREATE TABLE IF NOT EXISTS op_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, op TEXT NOT NULL,
      target_id TEXT NOT NULL, detail TEXT);
    CREATE TABLE IF NOT EXISTS nodes_revisions (
      node_id TEXT NOT NULL, memory_id TEXT, content TEXT NOT NULL, kind TEXT NOT NULL,
      importance REAL NOT NULL, superseded_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tour_routes (
      position INTEGER PRIMARY KEY, node_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS profile_blocks (
      scope TEXT PRIMARY KEY, content TEXT NOT NULL, version INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS profile_block_versions (
      scope TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL,
      source TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (scope, version));
    CREATE TABLE IF NOT EXISTS session_summaries (
      session_id TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS node_entities (
      node_id TEXT NOT NULL, entity_id TEXT NOT NULL,
      PRIMARY KEY (node_id, entity_id));
    CREATE TABLE IF NOT EXISTS facts (
      id TEXT PRIMARY KEY, entity_id TEXT NOT NULL, content TEXT NOT NULL,
      valid_at INTEGER NOT NULL, invalid_at INTEGER, replaced_by TEXT,
      source_node_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS observations (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, belief TEXT NOT NULL, status TEXT NOT NULL,
      sources_json TEXT NOT NULL, proof_count INTEGER NOT NULL, embedding BLOB,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_validated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS injection_snapshots (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, packet_hash TEXT NOT NULL,
      packet TEXT NOT NULL, memory_ids_json TEXT NOT NULL, has_curated INTEGER NOT NULL,
      compaction_count INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(node_id UNINDEXED, content, tokenize='unicode61');
    CREATE INDEX IF NOT EXISTS nodes_scope_status ON nodes (scope, status);
    CREATE INDEX IF NOT EXISTS nodes_kind_created ON nodes (kind, created_at);
    CREATE INDEX IF NOT EXISTS nodes_session_created ON nodes (source_session_id, created_at);
    CREATE INDEX IF NOT EXISTS tour_routes_node ON tour_routes (node_id);
    CREATE INDEX IF NOT EXISTS entities_name ON entities (name);
    CREATE INDEX IF NOT EXISTS node_entities_entity ON node_entities (entity_id);
    CREATE INDEX IF NOT EXISTS facts_entity ON facts (entity_id);
    CREATE INDEX IF NOT EXISTS observations_status ON observations (status, proof_count, updated_at);
    CREATE INDEX IF NOT EXISTS injection_session_created ON injection_snapshots (session_id, created_at);
  `)
    // v6 索引不在此处建：旧库此刻还没有 slot_room / next_review_at 列（迁移在后面才跑），
    // 对已存在的表建这两个索引会抛 no such column。新建库走下方补建，旧库由 MIGRATIONS['5'] 建。
    const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as unknown as { value: string } | undefined
    if (versionRow === undefined) {
      db.exec(`CREATE INDEX IF NOT EXISTS nodes_slot ON nodes (slot_room, slot_index);
        CREATE INDEX IF NOT EXISTS nodes_review_due ON nodes (next_review_at);
        CREATE INDEX IF NOT EXISTS nodes_memory_created ON nodes (memory_id, created_at);`)
      db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION))
    } else {
      // 顺序增量迁移：按 MIGRATIONS 逐版升到当前版本（保数据）；更高版本或断链（缺迁移）拒绝加载。
      let version = Number(versionRow.value)
      if (!Number.isInteger(version) || version > SCHEMA_VERSION) {
        throw new EngramError('SCHEMA_INCOMPATIBLE', message('store.schemaVersionTooNew', { found: versionRow.value, supported: SCHEMA_VERSION, path }))
      }
      if (version < SCHEMA_VERSION) {
        // 审计 F17：升版前做一致性快照（VACUUM INTO 会带上 WAL 内容，避免 copyFile 只拷主文件）。
        // 尽力而为：失败只警告不阻断升级；固定名字覆盖上次快照，避免无限累积（审计 F23）。
        const snapshotPath = `${path}.pre-migration`
        try {
          await rm(snapshotPath, { force: true })
          const quoted = snapshotPath.replaceAll("'", "''")
          db.exec(`VACUUM INTO '${quoted}'`)
        } catch (error) {
          console.warn(message('store.preMigrationSnapshotFailed', { path, msg: error instanceof Error ? error.message : String(error) }))
        }
      }
      while (version < SCHEMA_VERSION) {
        const migration = MIGRATIONS[String(version)]
        if (migration === undefined) {
          throw new EngramError('SCHEMA_INCOMPATIBLE', message('store.schemaMigrationMissing', { found: version, supported: SCHEMA_VERSION, path }))
        }
        withTransaction(() => {
          // ALTER TABLE ADD COLUMN 不支持 IF NOT EXISTS；逐条 ALTER 在执行前探测列存在性
          // （schema_version 已 ≤ 当前版本，但用户手工降级 + 部分列已存在时仍需幂等）。
          const safe = migration
            .split(';')
            .map(stmt => stmt.trim())
            .filter(stmt => stmt !== '')
            .filter(stmt => {
              const match = /^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/i.exec(stmt)
              if (match === null) return true
              const table = match[1]
              const column = match[2]
              const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]
              return !cols.some(c => c.name === column)
            })
          for (const stmt of safe) db.exec(stmt)
          version += 1
          db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(version))
        })
      }
    }

    // op_log 的查询索引：op_log 是唯一没有索引的表，而 hasAudit（WHERE op+detail）每个
    // 摄取回合至少跑两次、listForgottenWithTombs 按 target_id 连接、面板按 at 取最近——
    // 全是全表扫。op_log 的三列从 v1 起就存在，IF NOT EXISTS 幂等，新旧库同一条路，
    // 因此不占 schema 版本（列依赖类索引才需要走 MIGRATIONS，见 nodes_slot 的注释）。
    db.exec(`CREATE INDEX IF NOT EXISTS op_log_op_detail ON op_log (op, detail);
      CREATE INDEX IF NOT EXISTS op_log_target ON op_log (target_id);
      CREATE INDEX IF NOT EXISTS op_log_at ON op_log (at);`)
    // 向量矩阵代数的种子：旧库没有该键，从 0 起步——开库后缓存本就是空的，安全。
    // 不占 schema 版本（meta 键补种是幂等数据操作，非结构迁移）。
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('vector_gen', '0')").run()
    // 遗留自环边清理（0.13.23 前 callers 不跳过 from === to，真实库里存在 contradicts
    // 自环，治理界面把一条记忆与自己判成矛盾）。开库即清一次：干净库上是 no-op，幂等；
    // 只清 contradicts，其他边型的自环不属于本修复范围。
    // 删了什么要留痕：仅当真的删了行才写 op_log——干净库每次开库都写一行，
    // 等于把「没有的事」刷成日志。op_log 的 sqlLog 在后面才定义，这里就地 prepare。
    const removedSelfloops = Number(db.prepare('DELETE FROM edges WHERE type = \'contradicts\' AND from_id = to_id').run().changes)
    if (removedSelfloops > 0) {
      db.prepare('INSERT INTO op_log (at, op, target_id, detail) VALUES (?, ?, ?, ?)').run(
        Date.now(), 'edge-selfloop-cleanup', 'AUX', JSON.stringify({ removed: removedSelfloops, type: 'contradicts' }),
      )
    }
    currentDimension()
  } catch (error) {
    // 审计 N3：打开/迁移中途失败的句柄必须就地关掉——否则进程握着写锁直到退出，
    // 盘上修好了进程内也无法重试；Windows 上还会 EBUSY 砖死后续 restore。
    try { db.close() } catch { /* 目的是释放句柄；二次失败不遮盖原错误 */ }
    throw error
  }

  /** 维度不符导致读取降级时只提醒一次：检索是高频路径，逐次告警会淹掉日志。 */
  let warnedDegradedRead = false

  /**
   * 放行向量入库，或拒绝并说出两边的维度。
   *
   * 严格而不是「能比多少算多少」：截断后的相似度仍是个像样的数字，合并决策却会
   * 据此做出。空库由第一次写入定维；此后必须一致，换模型就要重建向量。
   * @throws EngramError(code=EMBEDDER_DIMENSION_MISMATCH) 维度与库中不符。
   */
  const guardDimension = (vector: Float32Array | Uint8Array): void => {
    const length = vector instanceof Float32Array
      ? vector.length
      : vector.byteLength / Float32Array.BYTES_PER_ELEMENT
    const expected = storedDim ?? length
    if (length !== expected || !Number.isInteger(length)) {
      throw new EngramError('EMBEDDER_DIMENSION_MISMATCH', message('store.embedderDimensionMismatch', { expected, found: length }))
    }
    if (vector instanceof Float32Array) guardFiniteVector(vector)
    storedDim = length
  }

  const sqlGet = db.prepare('SELECT * FROM nodes WHERE id = ?')
  const sqlGetMemory = db.prepare(`SELECT * FROM nodes WHERE memory_id = ?
    ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT 1`)
  const sqlInsert = db.prepare(`INSERT INTO nodes
    (id, memory_id, scope, kind, content, importance, confidence, status, created_at, last_accessed_at, access_count,
     source_session_id, source_round, source_seq, embedding, imagery_json,
     slot_room, slot_index, imagery_score, next_review_at, ease_factor, interval_days)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const sqlFtsInsert = db.prepare('INSERT INTO nodes_fts (node_id, content) VALUES (?, ?)')
  const sqlSetStatus = db.prepare('UPDATE nodes SET status = ?, last_accessed_at = ? WHERE id = ?')
  // 稳定身份不变量：同一 memory_id 至多一个 active。restore 回滚旧 revision 时，
  // 其余 active 兄弟先归档，并建立 restore → sibling 的 supersedes 边表达新方向。
  const sqlActiveMemorySiblings = db.prepare(`SELECT id FROM nodes
    WHERE memory_id = ? AND id != ? AND status = 'active'`)
  const sqlSetOutcome = db.prepare(`UPDATE nodes
    SET outcome = ?,
        confidence = CASE WHEN ? = 'success' THEN min(1.0, confidence + ${CONFIDENCE_BUMP}) ELSE max(0.0, confidence - ${OUTCOME_PENALTY}) END
    WHERE id = ?`)
  // 真实反馈强化（write-merge 专用）：复述并入与检索曝光无关——检索命中自 0.12.0 起
  // 不再 touch 记忆（读取保持读取），这是唯一会由「内容被判复述」触发的 confidence/计数增量。
  const sqlReinforce = db.prepare(`UPDATE nodes SET access_count = access_count + 1, last_accessed_at = ?,
    confidence = MIN(1, confidence + ${CONFIDENCE_BUMP}) WHERE id = ?`)
  const sqlLog = db.prepare('INSERT INTO op_log (at, op, target_id, detail) VALUES (?, ?, ?, ?)')
  // seq 边界的两个查询：闭馆整理的「自上轮以来有没有变更」判定（按 seq 而非时间戳）。
  const sqlCountOpsSince = db.prepare('SELECT op, COUNT(*) AS n FROM op_log WHERE seq > ? GROUP BY op')
  const sqlLatestAuditSeq = db.prepare('SELECT MAX(seq) AS s FROM op_log WHERE op = ?')
  const sqlHasAudit = db.prepare('SELECT 1 AS x FROM op_log WHERE op = ? AND detail = ? LIMIT 1')
  const sqlHasAuditWithTarget = db.prepare('SELECT 1 AS x FROM op_log WHERE op = ? AND detail = ? AND target_id = ? LIMIT 1')
  const sqlHasAuditExcludingTarget = db.prepare('SELECT 1 AS x FROM op_log WHERE op = ? AND detail = ? AND target_id != ? LIMIT 1')
  const sqlListAudit = db.prepare('SELECT detail FROM op_log WHERE op = ? AND detail IS NOT NULL ORDER BY seq')
  const sqlClearAudit = db.prepare('DELETE FROM op_log WHERE op = ? AND detail = ?')
  const sqlLogSize = db.prepare(`SELECT COUNT(*) AS rows,
    COALESCE(SUM(LENGTH(COALESCE(detail, '')) + LENGTH(COALESCE(target_id, ''))), 0) AS bytes FROM op_log`)
  const sqlLogCount = db.prepare('SELECT COUNT(*) AS n FROM op_log')
  // 基底事实（这库站在哪个模型上）住在 meta：不是操作日志，考古时不进 op_log。
  const sqlWriteMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const sqlOpLogById = db.prepare('SELECT at, op, target_id, detail FROM op_log WHERE target_id = ? ORDER BY seq DESC LIMIT ?')
  const sqlGetManyByIds = db.prepare('SELECT * FROM nodes WHERE id IN (SELECT value FROM json_each(?))')
  const sqlNeighborsBounded = db.prepare(`SELECT * FROM nodes WHERE id IN (
    WITH RECURSIVE walk(id, depth) AS (
      SELECT ?, 0
      UNION
      SELECT CASE WHEN e.from_id = walk.id THEN e.to_id ELSE e.from_id END, walk.depth + 1
      FROM edges e JOIN walk ON (e.from_id = walk.id OR e.to_id = walk.id)
      WHERE walk.depth < ? AND e.type IN ('supports','refines','related','supersedes','contradicts')
    )
    SELECT id FROM walk WHERE depth > 0
  )`)
  const sqlRecentOps = db.prepare('SELECT at, op, target_id, detail FROM op_log ORDER BY seq DESC LIMIT ?')
  // 遥测聚合走 GROUP BY：不把十万行明细拖进 JS 再扔掉（审计 N1——node:sqlite 同步
  // 驱动，物化即阻塞整个 DSH 进程）。两个语句都吃 op_log_at 索引的范围扫描。
  const sqlCountOps = db.prepare('SELECT op, COUNT(*) AS n FROM op_log WHERE at >= ? GROUP BY op')
  const sqlRevisionInsert = db.prepare('INSERT INTO nodes_revisions (node_id, memory_id, content, kind, importance, superseded_at) VALUES (?, ?, ?, ?, ?, ?)')
  const sqlRevisionsById = db.prepare('SELECT content, kind, importance, superseded_at FROM nodes_revisions WHERE memory_id = ? ORDER BY superseded_at DESC, rowid DESC')
  // #53：第二排序键不能是 confidence——0.12.0 起写入端只剩 write（缺省 0.5）与 distill（簇均值，
  // 实测落 0.3~0.35）两条缺省路径，confidence 的取值分布近似「谁写的」而不是质量判据。
  // created_at DESC 给同 importance 的并列一个 recency 次序，id ASC 让 LIMIT 截断点落在并列区时结果确定。
  const sqlTopActive = db.prepare("SELECT * FROM nodes WHERE scope = ? AND status = 'active' ORDER BY importance DESC, created_at DESC, id ASC LIMIT ?")
  const sqlEdgeUpsert = db.prepare('INSERT OR IGNORE INTO edges (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)')
  // 按来源复用同一条语句，沿边表主键顺序读取，避免先把所有来源的出边排完序。
  const sqlNeighbors = db.prepare(`SELECT e.to_id, e.type FROM edges e
    JOIN nodes n ON n.id = e.to_id AND n.status = 'active'
    WHERE e.from_id = ? AND e.type IN ('supports','refines','related')
      AND n.scope IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR n.slot_room IN (SELECT value FROM json_each(?)))
    ORDER BY e.to_id, e.type`)
  const sqlEdgesTouching = db.prepare('SELECT from_id, to_id, type FROM edges WHERE from_id = ? OR to_id = ?')
  const sqlContradictions = db.prepare(`SELECT e.from_id, e.to_id, e.created_at
    FROM edges e
    JOIN nodes first ON first.id = e.from_id AND first.status = 'active'
    JOIN nodes second ON second.id = e.to_id AND second.status = 'active'
    WHERE e.type = 'contradicts' AND e.from_id <> e.to_id
    ORDER BY e.created_at DESC LIMIT ?`)
  const sqlContradictionPair = db.prepare(`SELECT from_id, to_id, created_at FROM edges
    WHERE type = 'contradicts'
      AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))
    LIMIT 1`)
  const sqlEdgeDelete = db.prepare('DELETE FROM edges WHERE from_id = ? AND to_id = ? AND type = ?')
  const sqlCountBy = db.prepare('SELECT status, COUNT(*) AS n FROM nodes GROUP BY status')
  const sqlCountKind = db.prepare('SELECT kind, COUNT(*) AS n FROM nodes GROUP BY kind')
  const sqlCountEdges = db.prepare('SELECT COUNT(*) AS n FROM edges')
  const sqlCountOpLog = db.prepare('SELECT COUNT(*) AS n FROM op_log')
  const sqlCountRedacted = db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE content LIKE '%[REDACTED:%'")
  const sqlAllNodes = db.prepare('SELECT * FROM nodes ORDER BY created_at')
  const sqlAllEdges = db.prepare('SELECT * FROM edges')
  // 走廊图专用轻量查询：只选渲染所需的标量列与 41 字符内容头，不读 embedding BLOB / imagery_json / entities；
  // ORDER BY 保持与旧版 JS 排序同口径（重要度×置信度降序、同分按 created_at 升序），避免整库物化。
  const sqlCorridorNodes = db.prepare(`SELECT id, scope, kind, status, importance, confidence, substr(content, 1, 41) AS content_head
    FROM nodes
    WHERE status IN (SELECT value FROM json_each(?))
    ORDER BY (importance * confidence) DESC, created_at ASC, id ASC
    LIMIT ?`)
  const sqlCorridorCount = db.prepare(`SELECT COUNT(*) AS n
    FROM nodes
    WHERE status IN (SELECT value FROM json_each(?))`)
  const sqlCorridorEdges = db.prepare(`SELECT from_id, to_id, type, created_at
    FROM edges
    WHERE from_id IN (SELECT value FROM json_each(?))
      AND to_id IN (SELECT value FROM json_each(?))
    ORDER BY from_id, to_id, type`)
  // 导入路径：全字段插入（不经 write 的写入期自动化——导入条目保留导出侧的桩位/复习调度/时间戳），
  // 内容全等查重（nodes 无内容哈希列，个人库量级逐条 LIMIT 1 查询够用），实体别名并集回写。
  const sqlImportInsert = db.prepare(`INSERT INTO nodes
    (id, memory_id, scope, kind, content, importance, confidence, status, created_at, last_accessed_at, access_count,
     source_session_id, source_round, source_seq, embedding, outcome, imagery_json,
     slot_room, slot_index, imagery_score, next_review_at, ease_factor, interval_days, review_reps)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const sqlImportContentMatch = db.prepare('SELECT id FROM nodes WHERE content = ? LIMIT 1')
  const sqlImportEndpoints = db.prepare('SELECT id FROM nodes WHERE id IN (SELECT value FROM json_each(?))')
  const sqlImportAttachEmbedding = db.prepare('UPDATE nodes SET embedding = ? WHERE id = ?')
  // Пересчёт векторов (перевод базы, ремонт): таблица и поле приходят из объявления
  // схемы, поэтому подготовка запроса — по паре имён, а не заранее. Имя проверяется
  // на «простое» и берётся в кавычки: объявление — данные, и SQL из него не собирается.
  const vectorStatements = new Map<string, ReturnType<typeof db.prepare>>()
  const statementForVector = (table: string, vector: string): ReturnType<typeof db.prepare> => {
    const key = `${table}.${vector}`
    const cached = vectorStatements.get(key)
    if (cached !== undefined) return cached
    const simple = (name: string): string => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new EngramError('VECTOR_TARGET_BAD_NAME', `недопустимое имя таблицы или поля: ${name}`)
      }
      return `"${name}"`
    }
    const statement = db.prepare(`UPDATE ${simple(table)} SET ${simple(vector)} = ? WHERE id = ?`)
    vectorStatements.set(key, statement)
    return statement
  }
  const sqlImportEntityAliases = db.prepare('UPDATE entities SET aliases_json = ?, updated_at = ? WHERE id = ?')
  const sqlDecay = db.prepare(`UPDATE nodes SET status = 'archived'
    WHERE status = 'active' AND importance < ? AND last_accessed_at < ? AND next_review_at IS NULL`)
  // 与 sqlDecay 同判准的先行 SELECT：先取本次将归档的 id，归档后做证据死亡传播（#48）。
  // 单连接单写者，SELECT 与 UPDATE 之间无并发窗口，两次判准必然命中同一批行。
  const sqlDecayVictims = db.prepare(`SELECT id FROM nodes
    WHERE status = 'active' AND importance < ? AND last_accessed_at < ? AND next_review_at IS NULL`)
  // 进入 SM-2 复习调度的条目（next_review_at 非空）不参与自动衰减：到期未复习的记忆
  // 该被优先复习而非归档，其退出由翻新清单 demote 规则（人工确认）接管。
  const sqlScheduleReview = db.prepare(`UPDATE nodes
    SET next_review_at = ?, ease_factor = ?, interval_days = ?, review_reps = ?, last_accessed_at = ?
    WHERE id = ?`)
  const sqlDueReviews = db.prepare(`SELECT * FROM nodes
    WHERE status = 'active' AND next_review_at IS NOT NULL AND next_review_at <= ?
    ORDER BY next_review_at ASC LIMIT ?`)
  // 遗忘腾出容量，保留原桩号。MAX 必须包含空桩，否则恢复旧记忆时会重号。
  const sqlSlotCounts = db.prepare(`SELECT slot_room AS room, MAX(slot_index) AS maxIndex,
    COUNT(*) FILTER (WHERE status != 'forgotten') AS n
    FROM nodes WHERE slot_room IS NOT NULL GROUP BY slot_room`)
  const sqlSetSlot = db.prepare('UPDATE nodes SET slot_room = ?, slot_index = ? WHERE id = ?')
  const sqlUnslotted = db.prepare(`SELECT * FROM nodes WHERE slot_room IS NULL AND status = 'active'
    ORDER BY kind, created_at`)
  const sqlRouteAppend = db.prepare(`INSERT INTO tour_routes (position, node_id)
    VALUES ((SELECT COALESCE(MAX(position), -1) + 1 FROM tour_routes), ?)`)
  const sqlRouteList = db.prepare('SELECT position, node_id FROM tour_routes ORDER BY position')
  const sqlRouteHas = db.prepare('SELECT 1 AS x FROM tour_routes WHERE node_id = ? LIMIT 1')
  const sqlSlotNeighbors = db.prepare(`SELECT id FROM nodes
    WHERE slot_room = ? AND slot_index IN (?, ?) AND status = 'active' AND id != ? AND scope = ?`)
  const sqlListPlacards = db.prepare(`SELECT slot_room AS room, json_extract(imagery_json, '$.caption') AS caption
    FROM nodes WHERE imagery_json IS NOT NULL AND status = 'active'`)
  const sqlPurgeNodes = db.prepare('DELETE FROM nodes')
  const sqlPurgeEdges = db.prepare('DELETE FROM edges')
  const sqlPurgeFts = db.prepare('DELETE FROM nodes_fts')
  const sqlPurgeLog = db.prepare('DELETE FROM op_log')
  const sqlPurgeRoutes = db.prepare('DELETE FROM tour_routes')
  const sqlPurgeProfileBlocks = db.prepare('DELETE FROM profile_blocks')
  const sqlPurgeProfileVersions = db.prepare('DELETE FROM profile_block_versions')
  const sqlPurgeSessionSummaries = db.prepare('DELETE FROM session_summaries')
  // 画像 curated block：当前态读写 + 版本链追加/查询。
  const sqlProfileBlockGet = db.prepare('SELECT scope, content, version, updated_at FROM profile_blocks WHERE scope = ?')
  const sqlProfileBlockUpsert = db.prepare(`INSERT INTO profile_blocks (scope, content, version, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET content = excluded.content, version = excluded.version, updated_at = excluded.updated_at`)
  const sqlProfileVersionInsert = db.prepare('INSERT INTO profile_block_versions (scope, version, content, source, at) VALUES (?, ?, ?, ?, ?)')
  const sqlProfileVersionsList = db.prepare('SELECT scope, version, content, source, at FROM profile_block_versions WHERE scope = ? ORDER BY version DESC LIMIT ?')
  const sqlProfileVersionGet = db.prepare('SELECT scope, version, content, source, at FROM profile_block_versions WHERE scope = ? AND version = ?')
  // 会话摘要：upsert（每会话一条，重跑覆盖）+ 单查 + 按会话 id 批量查（episodeTimeline 组头）。
  const sqlSessionSummaryUpsert = db.prepare(`INSERT INTO session_summaries (session_id, summary, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (session_id) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at`)
  const sqlSessionSummaryGet = db.prepare('SELECT session_id, summary FROM session_summaries WHERE session_id = ?')
  const sqlSessionSummaryMany = db.prepare('SELECT session_id, summary FROM session_summaries WHERE session_id IN (SELECT value FROM json_each(?))')
  const sqlInjectionInsert = db.prepare(`INSERT INTO injection_snapshots
    (id, session_id, packet_hash, packet, memory_ids_json, has_curated, compaction_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const sqlInjectionHead = `SELECT id, session_id, packet_hash, memory_ids_json, has_curated,
    compaction_count, LENGTH(CAST(packet AS BLOB)) AS packet_bytes, created_at FROM injection_snapshots`
  const sqlInjectionList = db.prepare(`${sqlInjectionHead} ORDER BY created_at DESC, id DESC LIMIT ?`)
  const sqlInjectionListSession = db.prepare(`${sqlInjectionHead} WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
  const sqlInjectionCount = db.prepare('SELECT COUNT(*) AS n FROM injection_snapshots')
  const sqlInjectionCountSession = db.prepare('SELECT COUNT(*) AS n FROM injection_snapshots WHERE session_id = ?')
  const sqlInjectionGet = db.prepare(`SELECT id, session_id, packet_hash, packet, memory_ids_json, has_curated,
    compaction_count, LENGTH(CAST(packet AS BLOB)) AS packet_bytes, created_at FROM injection_snapshots WHERE id = ?`)
  const sqlInjectionPrune = db.prepare('DELETE FROM injection_snapshots WHERE created_at < ?')
  const sqlEntityAll = db.prepare('SELECT * FROM entities')
  const sqlEntityGet = db.prepare('SELECT * FROM entities WHERE id = ?')
  const sqlEntityInsert = db.prepare('INSERT INTO entities (id, name, kind, aliases_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
  const sqlEntityTouch = db.prepare('UPDATE entities SET updated_at = ? WHERE id = ?')
  const sqlNodeEntityInsert = db.prepare('INSERT OR IGNORE INTO node_entities (node_id, entity_id) VALUES (?, ?)')
  const sqlEntityByNode = db.prepare(`SELECT e.* FROM node_entities ne JOIN entities e ON e.id = ne.entity_id
    WHERE ne.node_id = ? ORDER BY e.name`)
  const sqlEntityMemoryCounts = db.prepare(`SELECT ne.entity_id AS id, COUNT(*) AS n FROM node_entities ne
    JOIN nodes n ON n.id = ne.node_id WHERE n.status = 'active' GROUP BY ne.entity_id`)
  const sqlEntityMemories = db.prepare(`SELECT n.* FROM node_entities ne JOIN nodes n ON n.id = ne.node_id
    WHERE ne.entity_id = ? AND n.status = 'active' ORDER BY n.created_at DESC LIMIT ?`)
  const sqlPurgeEntities = db.prepare('DELETE FROM entities')
  const sqlPurgeNodeEntities = db.prepare('DELETE FROM node_entities')
  const sqlFactInsert = db.prepare(`INSERT INTO facts
    (id, entity_id, content, valid_at, invalid_at, replaced_by, source_node_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)`)
  const sqlFactInvalidate = db.prepare('UPDATE facts SET invalid_at = ?, replaced_by = ?, updated_at = ? WHERE id = ?')
  const sqlFactGet = db.prepare('SELECT * FROM facts WHERE id = ?')
  const sqlPurgeFacts = db.prepare('DELETE FROM facts')
  // 巩固信念（schema v12）：embedding 为可空 BLOB，更新时按需替换。
  const sqlObservationInsert = db.prepare(`INSERT INTO observations
    (id, scope, belief, status, sources_json, proof_count, embedding, created_at, updated_at, last_validated_at)
    VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`)
  const sqlObservationGet = db.prepare('SELECT * FROM observations WHERE id = ?')
  const sqlObservationUpdate = db.prepare(`UPDATE observations
    SET belief = ?, status = ?, sources_json = ?, proof_count = ?,
      embedding = COALESCE(?, embedding), updated_at = ?, last_validated_at = ? WHERE id = ?`)
  const sqlObservationSetStatus = db.prepare('UPDATE observations SET status = ?, updated_at = ?, last_validated_at = ? WHERE id = ?')
  const sqlObservationMarkStale = db.prepare('UPDATE observations SET status = \'stale\' WHERE id = ?')
  const sqlObservationRefute = db.prepare('UPDATE observations SET status = \'refuted\', updated_at = ? WHERE id = ?')
  // 证据死亡预筛（#48）：sources_json 含 `"id"` 子串的 active/stale 信念。UUID 字符集不含
  // 引号，带引号子串不会误命中相邻 id；精确成员校验由 detachArchivedEvidence 在 JSON.parse 后做。
  const sqlObservationEvidenceHit = db.prepare(`SELECT id, sources_json FROM observations
    WHERE status IN ('active','stale') AND instr(sources_json, ?) > 0`)
  // 扣源降级（#48）：证据尚有余时置 stale 并重写证据链与 proof_count。
  // 刻意不刷 updated_at——与 sqlObservationMarkStale 同纪律，复核队列顺序语义不被传播打乱。
  const sqlObservationDetachStale = db.prepare('UPDATE observations SET status = \'stale\', sources_json = ?, proof_count = ? WHERE id = ?')
  // 与三个 nodes 向量池同一坏行标准（审计 N10）：一个损坏行曾让整场 reflect 中止。
  const sqlObservationActiveVectors = db.prepare(`SELECT * FROM observations WHERE status != 'refuted' AND embedding IS NOT NULL AND LENGTH(embedding) % ${Float32Array.BYTES_PER_ELEMENT} = 0`)
  const sqlPurgeObservations = db.prepare('DELETE FROM observations')

  /**
   * 归档传播（#48 Fix A）：源记忆死亡（forget/闭馆/supersede/蒸馏/衰减归档）时，把以它为
   * 证据的 active/stale 信念扣源——instr 带引号子串只是预筛，落库前对 JSON.parse 结果做
   * 精确成员过滤再去重。证据耗尽置 refuted（与 refuteObservation 同款：刷 updated_at，
   * last_validated_at 保留为上次成立时间）；尚有余证置 stale 并重写 sources_json/proof_count
   * （不刷 updated_at，复核队列顺序语义不变）。refuted 是终态审计标记，不参与传播；
   * restore 也不调用本 helper：节点复活时信念保持既有状态，由下次复核确认回来。
   * 返回 { staled, refuted } 计数，调用方可忽略。
   */
  const detachArchivedEvidence = (nodeIds: readonly string[]): { staled: number; refuted: number } => {
    const dead = [...new Set(nodeIds.map(String))].filter(nodeId => nodeId !== '')
    let staled = 0
    let refuted = 0
    const processed = new Set<string>()
    for (const deadId of dead) {
      const hits = sqlObservationEvidenceHit.all(`"${deadId}"`) as unknown as { id: string; sources_json: string }[]
      for (const hit of hits) {
        // 一条信念可能同时含多个本次死 id：按观察行去重，一次过滤掉全部死 id 落一次库。
        if (processed.has(hit.id)) continue
        processed.add(hit.id)
        let sources: string[]
        try {
          const parsed: unknown = JSON.parse(hit.sources_json)
          sources = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
        } catch {
          // sources_json 由本插件自写，解析失败按空证据兜底（与读侧同一纪律）。
          sources = []
        }
        const remaining = [...new Set(sources.filter(source => !dead.includes(source)))]
        if (remaining.length === 0) {
          sqlObservationRefute.run(Date.now(), hit.id)
          refuted += 1
        } else {
          sqlObservationDetachStale.run(JSON.stringify(remaining), remaining.length, hit.id)
          staled += 1
        }
      }
    }
    return { staled, refuted }
  }

  /** FTS 道：按 scope 集合检索（占位符动态生成，scope 集合由调用方去重）；rooms 非空时只查指定房间。 */
  const ftsSearch = (match: string, scopes: readonly EngramScope[], rooms: readonly string[] | undefined): NodeRow[] => {
    const placeholders = scopes.map(() => '?').join(',')
    const roomCond = rooms === undefined || rooms.length === 0
      ? ''
      : ` AND n.slot_room IN (${rooms.map(() => '?').join(',')})`
    return db.prepare(`SELECT n.* FROM nodes_fts f JOIN nodes n ON n.id = f.node_id
      WHERE nodes_fts MATCH ? AND n.status = 'active' AND n.scope IN (${placeholders})${roomCond}
      ORDER BY bm25(nodes_fts) LIMIT ${RANK_POOL}`).all(match, ...scopes, ...(rooms ?? [])) as unknown as NodeRow[]
  }

  /** 向量候选池：active 且带向量的条目，按 scope 集合过滤（占位符动态生成）；rooms 非空时只查指定房间。
   *  长度非 4 倍数的 BLOB（损坏行）不进池：读道按 computeStoredDim 同一标准跳过，
   *  否则一个坏行让 blobToVec 抛 RangeError，整个 engram_search 报错而不是降级（审计 N10）。 */
  const vectorPool = (scopes: readonly EngramScope[], rooms: readonly string[] | undefined): NodeRow[] => {
    const placeholders = scopes.map(() => '?').join(',')
    const roomCond = rooms === undefined || rooms.length === 0
      ? ''
      : ` AND slot_room IN (${rooms.map(() => '?').join(',')})`
    return db.prepare(`SELECT * FROM nodes WHERE status = 'active' AND embedding IS NOT NULL AND LENGTH(embedding) % ${Float32Array.BYTES_PER_ELEMENT} = 0 AND scope IN (${placeholders})${roomCond}`)
      .all(...scopes, ...(rooms ?? [])) as unknown as NodeRow[]
  }

  /**
   * 向量道的进程内打包矩阵（审计 P1-2）。双道检索每次查询、写入处置（最近邻/矛盾探测）
   * 每次写入都要全池余弦：旧实现逐行 new Float32Array + 逐行调 cosine——一万条即单扫
   * 15MB 垃圾、380 万次乘加，scope=all 一次检索最多十二连扫。打包成单个 Float32Array
   * 后用紧凑点积循环一次算完：一次分配、零逐行对象、无函数调用开销。
   *
   * 失效：gen 取 meta.vector_gen（写侧自增，见 sqlVectorGenBump）。所有会改变候选集的
   * 写路径都必须显式 bumpVectorMatrix()：op_log 写侧路径（insertRecord/update/forget/
   * forgetWithTombstone/restore/import/decay/reinforce）与排桩（assignSlot/backfillSlots，
   * 房间过滤随 slot_room 走）各自调用；例外只有 attachEmbeddings / rewriteVectors /
   * purge 三个——它们原本就显式调用。新增会改 nodes.embedding / status / slot_room 的
   * 写路径时必须补失效，否则检索对着旧矩阵打分——这条约定与「加列走 MIGRATIONS」同级，忘不得。
   *
   * 上限：超过 VECTOR_MATRIX_MAX_ROWS 不缓存（常数内存上界），调用方回落逐行流式扫描
   * ——那个量级该上 sqlite-vec，而不是把 150MB 钉在进程里。
   */
  const VECTOR_MATRIX_MAX_ROWS = 50_000
  // 代数只由写侧推动（meta.vector_gen，PK 单行读，与旧 MAX(seq) 同量级）：读侧审计行
  // （search-exposure 等）不再推动——否则每次检索都让下一次检索重打包一次矩阵，
  // engram_search 一次工具调用最多 3 查询 × 3 scope 连环重建。键在开库时补种（见迁移段后）。
  const sqlVectorGen = db.prepare("SELECT value FROM meta WHERE key = 'vector_gen'")
  const sqlVectorGenBump = db.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'vector_gen'")
  // 行数用 COUNT 先探（索引范围扫、零物化）：超限直接判 overflow，不把 6 万行 ×
  // 1.5KB 的 BLOB 拖进内存再扔掉——那会让回落路径比旧实现还多一次全池物化。
  const sqlMatrixCount = db.prepare(`SELECT COUNT(*) AS n FROM nodes WHERE status = 'active' AND embedding IS NOT NULL AND LENGTH(embedding) % ${Float32Array.BYTES_PER_ELEMENT} = 0`)
  const sqlMatrixPool = db.prepare(`SELECT id, scope, slot_room, embedding FROM nodes WHERE status = 'active' AND embedding IS NOT NULL AND LENGTH(embedding) % ${Float32Array.BYTES_PER_ELEMENT} = 0`)
  interface VectorMatrix {
    readonly gen: number
    readonly dim: number
    readonly ids: readonly string[]
    readonly packed: Float32Array
    /** 每行的 scope 序号（0 user / 1 project / 2 shared）——scope 过滤是逐行一个分支。 */
    readonly scopeIdx: Uint8Array
    /** 每行的房间序号（0xFFFF = 无房间）；房名字表随用随建。 */
    readonly roomIdx: Uint16Array
  }
  const SCOPE_ORDER: readonly EngramScope[] = ['user', 'project', 'shared']
  let vecMatrix: VectorMatrix | undefined
  /** overflow 判定按 gen 缓存：超限库里每次查询都 COUNT 一次（O(索引)），不再物化全池。 */
  let vecOverflowGen = -1
  /** 实际打包次数（测试观测点 __vectorMatrixPacks 读取；非功能计数）。 */
  let vectorMatrixPacks = 0
  const roomTable = new Map<string, number>()
  const bumpVectorMatrix = (): void => {
    // 写侧代数自增 + 缓存作废。自增落 meta：共用 dbDir 的其他进程也能看到代数推进。
    sqlVectorGenBump.run()
    vecMatrix = undefined
    vecOverflowGen = -1
  }
  const vectorMatrix = (): VectorMatrix | 'overflow' | undefined => {
    const genRow = sqlVectorGen.get() as unknown as { value: string } | undefined
    const gen = genRow === undefined ? 0 : Number(genRow.value)
    if (vecMatrix !== undefined && vecMatrix.gen === gen) return vecMatrix
    if (vecOverflowGen === gen) return 'overflow'
    const count = Number((sqlMatrixCount.get() as unknown as { n: number }).n)
    if (count === 0) { vecMatrix = undefined; return undefined }
    if (count > VECTOR_MATRIX_MAX_ROWS) { vecOverflowGen = gen; return 'overflow' }
    const all = sqlMatrixPool.all() as unknown as { id: string; scope: string; slot_room: string | null; embedding: Uint8Array }[]
    // 维度取多数派（平局取小）——与 computeStoredDim 同一口径。守卫闸之后本不该有
    // 混维行，但旧库可能带着守卫上线前的历史混合；少数派行不打包（摆不进统一
    // 步长的矩阵，set 越界会炸），它们与旧读道一样被晾在语义道之外。
    const dimCounts = new Map<number, number>()
    for (const row of all) {
      const d = row.embedding.byteLength / Float32Array.BYTES_PER_ELEMENT
      dimCounts.set(d, (dimCounts.get(d) ?? 0) + 1)
    }
    const dim = [...dimCounts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0]
    const rows = dimCounts.size === 1 ? all : all.filter(row => row.embedding.byteLength / Float32Array.BYTES_PER_ELEMENT === dim)
    const packed = new Float32Array(rows.length * dim)
    const scopeIdx = new Uint8Array(rows.length)
    const roomIdx = new Uint16Array(rows.length)
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!
      const blob = row.embedding
      // 打包循环里做一次视图换算（blobToVec 的逐行 slice+拷贝在这里摊销成零），
      // 并就地归一化：写入侧不保证归一（那是 embedder 的职责），而点积当余弦用的
      // 前提是两侧单位长。归一一次打包进矩阵，比每次查询逐行除省一个数量级。
      // 零向量保持原样：点积恒 0，过不了 MIN_COSINE 阈（与旧 cosine 的 NaN 同效）。
      const floats = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / Float32Array.BYTES_PER_ELEMENT)
      let norm = 0
      for (let k = 0; k < floats.length; k += 1) norm += floats[k]! * floats[k]!
      norm = Math.sqrt(norm)
      const base = i * dim
      if (norm > 0) {
        for (let k = 0; k < floats.length; k += 1) packed[base + k] = floats[k]! / norm
      }
      scopeIdx[i] = Math.max(0, SCOPE_ORDER.indexOf(row.scope as EngramScope))
      if (row.slot_room === null) {
        roomIdx[i] = 0xffff
      } else {
        let idx = roomTable.get(row.slot_room)
        if (idx === undefined) { idx = roomTable.size; roomTable.set(row.slot_room, idx) }
        roomIdx[i] = idx
      }
    }
    vecMatrix = { gen, dim, ids: rows.map(row => row.id), packed, scopeIdx, roomIdx }
    vectorMatrixPacks += 1
    return vecMatrix
  }
  /** 归一化副本（零向量原样返回）。查询侧每次调用做一次，行侧在打包时已归一。 */
  const unit = (vector: Float32Array): Float32Array => {
    let norm = 0
    for (let k = 0; k < vector.length; k += 1) norm += vector[k]! * vector[k]!
    norm = Math.sqrt(norm)
    if (norm === 0) return vector
    const out = new Float32Array(vector.length)
    for (let k = 0; k < vector.length; k += 1) out[k] = vector[k]! / norm
    return out
  }
  /** 紧凑点积：矩阵第 i 行与单位化 query 的内积（行已在打包时归一化，等价余弦）。 */
  const dotAt = (matrix: VectorMatrix, i: number, queryUnit: Float32Array): number => {
    const base = i * matrix.dim
    let dot = 0
    for (let k = 0; k < matrix.dim; k += 1) dot += queryUnit[k]! * matrix.packed[base + k]!
    return dot
  }
  /** RRF 计分累加：同 id 多道命中合并（via 升级为 both）。 */
  const addScore = (
    scores: Map<string, { score: number; via: SearchHit['via'] }>,
    id: string, add: number, via: 'fts' | 'vec',
  ): void => {
    const existing = scores.get(id)
    if (existing === undefined) scores.set(id, { score: add, via })
    else scores.set(id, { score: existing.score + add, via: 'both' })
  }

  const getRow = (id: string): NodeRow | undefined => sqlGet.get(id) as unknown as NodeRow | undefined

  /**
   * 写入公共体：插入节点 + FTS + 操作日志（不建边、不开事务）。
   * 事务由调用方持有（withTransaction）。
   */
  const insertRecord = (
    id: MemoryId, input: WriteInput, content: string,
    importance: number, confidence: number, at: number,
    sourceSessionId: string | null, embedding: Float32Array | Uint8Array | null,
    imagery: ImageryLabel | undefined, op: string,
  ): void => {
    // 写入即失效向量矩阵（write/update/supersedeMany 经此处统一覆盖）。
    bumpVectorMatrix()
    // 维度不符的向量连落库的机会都不给：截断比较会把两条本不可比的记录当成相似。
    if (embedding !== null) guardDimension(embedding)
    // Float32Array 不是合法 BLOB 参数，落库前转字节视图；Uint8Array 直传。
    const stored = embedding === null
      ? null
      : embedding instanceof Float32Array ? vecToBlob(embedding) : embedding
    // 初始排期：进入复习调度的条目 ease 从 SM-2 默认 INITIAL_EASE、间隔 0（等首次答题推进）起。
    const initialReview = input.initialReviewAt ?? null
    const safeImportance = clampUnit(importance, 0.5)
    const safeConfidence = clampUnit(confidence, 0.5)
    sqlInsert.run(
      id, input.memoryId ?? id, input.scope, input.kind, content, safeImportance, safeConfidence, at, at,
      sourceSessionId, input.sourceRound ?? null, input.sourceSeq ?? null, stored,
      imageryToJson(imagery),
      input.slot?.room ?? null, input.slot?.index ?? null, input.imageryScore ?? null,
      initialReview, initialReview === null ? null : INITIAL_EASE, initialReview === null ? null : 0,
    )
    sqlFtsInsert.run(id, tokenizeForFts(content))
    sqlLog.run(at, op, id, JSON.stringify({ kind: input.kind, scope: input.scope }))
  }

  /** 邻居收集：该 id 触及的全部边按类型分组（supersedes 分方向）。 */
  const edgeGroups = (id: MemoryId): Pick<ReviewView, 'supersededBy' | 'supersedes' | 'contradicts' | 'related'> => {
    const rows = sqlEdgesTouching.all(id, id) as unknown as { from_id: string; to_id: string; type: string }[]
    const supersededBy: string[] = []
    const supersedes: string[] = []
    const contradicts: string[] = []
    const related: string[] = []
    for (const edge of rows) {
      if (edge.type === 'supersedes') {
        if (edge.to_id === id) supersededBy.push(edge.from_id)
        else supersedes.push(edge.to_id)
      } else if (edge.type === 'contradicts') {
        contradicts.push(edge.from_id === id ? edge.to_id : edge.from_id)
      } else if (edge.type === 'related' || edge.type === 'supports' || edge.type === 'refines') {
        related.push(edge.from_id === id ? edge.to_id : edge.from_id)
      }
    }
    return {
      supersededBy: supersededBy.map(asMemoryId),
      supersedes: supersedes.map(asMemoryId),
      contradicts: contradicts.map(asMemoryId),
      related: related.map(asMemoryId),
    }
  }

  /**
   * 写入期自动化（save/批量/摄取/update/蒸馏全部写入路径统一在此落地；调用方须已持事务）：
   * 1) 排桩——显式 slot 优先，否则按 kind 分房自动分配（满员开新房并记 op_log）；
   * 2) 门牌评分——有铭牌时按「唯一/差异化/带日期」启发式落库；
   * 3) 初始排期——reviewScheduling 开启且未显式指定时，1 天后首次到期（显式 null = 明确不排期）；
   * 4) 巡游路线——有桩位的条目登记到固定路线末尾。
   * @returns 合入 WriteInput 的自动化字段。
   */
  const applyWriteAutomation = (input: WriteInput, id: MemoryId, at: number, imagery: ImageryLabel | undefined): Pick<WriteInput, 'slot' | 'imageryScore' | 'initialReviewAt'> => {
    let slot = input.slot
    if (slot === undefined && automation.autoSlot) {
      const occupancy: Record<string, RoomState> = {}
      for (const row of sqlSlotCounts.all() as unknown as { room: string; maxIndex: number; n: number }[]) {
        occupancy[row.room] = { count: row.n, maxIndex: row.maxIndex }
      }
      const assigned = assignSlot(input.kind, occupancy)
      slot = assigned.slot
      if (assigned.openedNewRoom) {
        sqlLog.run(at, 'room-open', 'BATCH', JSON.stringify({ room: slot.room, kind: input.kind }))
      }
    }
    let imageryScore = input.imageryScore
    if (imageryScore === undefined && imagery !== undefined) {
      const placards = (sqlListPlacards.all() as unknown as { room: string | null; caption: string | null }[])
        .filter((row): row is { room: string | null; caption: string } => typeof row.caption === 'string' && row.caption !== '')
      imageryScore = scorePlacard(imagery.caption, {
        existingCaptions: placards.map(row => row.caption),
        roomCaptions: slot === undefined ? [] : placards.filter(row => row.room === slot.room).map(row => row.caption),
      })
    }
    // initialReviewAt 显式给 null = 调用方明确不排期（历史回填：不让回填条目涌入复习队列）；
    // undefined 才走自动化默认（reviewScheduling 开启时 1 天后首次到期）。
    const initialReviewAt = input.initialReviewAt === undefined
      ? (automation.reviewScheduling ? at + 86_400_000 : undefined)
      : input.initialReviewAt ?? undefined
    if (slot !== undefined && sqlRouteHas.get(id) === undefined) sqlRouteAppend.run(id)
    return {
      ...(slot === undefined ? {} : { slot }),
      ...(imageryScore === undefined ? {} : { imageryScore }),
      ...(initialReviewAt === undefined ? {} : { initialReviewAt }),
    }
  }

  /** 只核对导入边引用的存量端点，避免把全库正文和向量读入 JS。 */
  const existingEndpoints = (edges: readonly MemoryEdge[], incoming: ReadonlySet<MemoryId>): Set<string> => {
    const ids = new Set<MemoryId>()
    for (const edge of edges) {
      if (!incoming.has(edge.from)) ids.add(edge.from)
      if (!incoming.has(edge.to)) ids.add(edge.to)
    }
    if (ids.size === 0) return new Set()
    const rows = sqlImportEndpoints.all(JSON.stringify([...ids])) as unknown as { id: string }[]
    return new Set(rows.map(row => row.id))
  }

  /** 导入分类（importPreview 与 importData 共用）：id 占用时比内容全等，否则查内容是否与库内他条全等。 */
  const classifyForImport = (records: readonly MemoryRecord[]): {
    record: MemoryRecord
    content: string
    classification: ImportEntryClass
    duplicateOf?: MemoryId
  }[] =>
    records.map(record => {
      const content = String(record.content ?? '').trim()
      const occupied = getRow(record.id)
      if (occupied !== undefined) {
        if (occupied.content === content) {
          return { record, content, classification: 'duplicate' as const, duplicateOf: asMemoryId(occupied.id) }
        }
        return { record, content, classification: 'conflict' as const, duplicateOf: asMemoryId(occupied.id) }
      }
      const hit = sqlImportContentMatch.get(content) as unknown as { id: string } | undefined
      if (hit !== undefined) {
        return { record, content, classification: 'duplicate' as const, duplicateOf: asMemoryId(hit.id) }
      }
      return { record, content, classification: 'new' as const }
    })

  const store: EngramStore = {
    async write(input: WriteInput) {
      const content = input.content.trim()
      if (content === '') throw new EngramError('EMPTY_CONTENT', message('store.contentEmpty'))
      const id = asMemoryId(randomUUID())
      const at = Date.now()
      withTransaction(() => {
        const automationFields = applyWriteAutomation(input, id, at, input.imagery)
        insertRecord(id, { ...input, ...automationFields }, content, input.importance ?? 0.5, input.confidence ?? 0.5, at, input.sourceSessionId ?? null, input.embedding ?? null, input.imagery, 'write')
      })
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async get(id: MemoryId) {
      const row = getRow(id)
      return row === undefined ? undefined : rowToRecord(row)
    },

    /** 稳定逻辑身份 → 当前修订（active 优先，其次最新版）。 */
    async getMemory(id: MemoryId) {
      const row = sqlGetMemory.get(id) as unknown as NodeRow | undefined
      return row === undefined ? undefined : rowToRecord(row)
    },

    async getMany(ids: readonly MemoryId[]): Promise<MemoryRecord[]> {
      if (ids.length === 0) return []
      const seen = new Set<string>()
      const unique: MemoryId[] = []
      for (const id of ids) if (!seen.has(id)) { seen.add(id); unique.push(id) }
      const rows = sqlGetManyByIds.all(JSON.stringify(unique.map(id => String(id)))) as unknown as NodeRow[]
      const map = new Map<string, MemoryRecord>()
      for (const row of rows) map.set(row.id, rowToRecord(row))
      // 保留入参顺序，缺失静默跳过。
      return unique.map(id => map.get(id)).filter((r): r is MemoryRecord => r !== undefined)
    },

    async neighbors(id: MemoryId, depth: number): Promise<MemoryRecord[]> {
      const boundedDepth = Math.min(Math.max(1, Math.floor(depth)), 3)
      const rows = sqlNeighborsBounded.all(String(id), boundedDepth) as unknown as NodeRow[]
      const seen = new Set<string>([String(id)])
      const result: MemoryRecord[] = []
      for (const row of rows) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        result.push(rowToRecord(row))
      }
      return result
    },

    async search(query, queryVector): Promise<SearchResult> {
      const limit = query.limit ?? 8
      type Scored = { score: number; via: SearchHit['via'] }
      const scores = new Map<string, Scored>()

      // 道 1：FTS5 关键词（2-gram OR）。
      const match = ftsMatchExpression(query.text)
      if (match !== undefined) {
        ftsSearch(match, query.scopes, query.rooms).forEach((row, index) => {
          scores.set(row.id, { score: 1 / (RRF_K + index + 1), via: 'fts' })
        })
      }

      // 道 2：向量余弦（active 且带向量的条目全量参与）。
      // 维度不符时这一路整体降级，而不是把检索打掉：写侧已经拒绝异维向量入库，
      // 所以走到这里只可能是「换了模型，库里还是旧模型的向量」——关键词一路照常，
      // 结果里标记 degraded，用户仍能搜到东西，也知道语义一路没参与。
      let degraded = true
      if (queryVector !== undefined) {
        try {
          const matrix = vectorMatrix()
          if (matrix === undefined) {
            // 空池：向量道无事可做，不算降级（与旧行为一致——空池 ranked=[] 也不降级）。
            degraded = false
          } else if (matrix === 'overflow') {
            // 超打包上限：逐行流式扫（分配多但内存有界；这个量级该换 sqlite-vec）。
            const ranked = vectorPool(query.scopes, query.rooms)
              .map(row => ({ id: row.id, sim: cosine(queryVector, blobToVec(row.embedding!)) }))
              .filter(entry => entry.sim >= MIN_COSINE)
              .sort((a, b) => b.sim - a.sim)
              .slice(0, RANK_POOL)
            ranked.forEach((entry, index) => { addScore(scores, entry.id, 1 / (RRF_K + index + 1), 'vec') })
            degraded = false
          } else {
            if (queryVector.length !== matrix.dim) {
              throw new EngramError('EMBEDDER_DIMENSION_MISMATCH', message('store.embedderDimensionMismatch', { expected: matrix.dim, found: queryVector.length }))
            }
            const scopeMask = query.scopes.reduce((mask, scope) => mask | (1 << Math.max(0, SCOPE_ORDER.indexOf(scope))), 0)
            const roomSet = query.rooms === undefined || query.rooms.length === 0
              ? null
              : new Set(query.rooms.map(room => roomTable.get(room) ?? -1))
            const queryUnit = unit(queryVector)
            const hits: { index: number; sim: number }[] = []
            for (let i = 0; i < matrix.ids.length; i += 1) {
              if ((scopeMask & (1 << matrix.scopeIdx[i]!)) === 0) continue
              if (roomSet !== null && !roomSet.has(matrix.roomIdx[i]!)) continue
              const sim = dotAt(matrix, i, queryUnit)
              if (sim >= MIN_COSINE) hits.push({ index: i, sim })
            }
            hits.sort((a, b) => b.sim - a.sim)
            hits.slice(0, RANK_POOL).forEach((hit, index) => {
              addScore(scores, matrix.ids[hit.index]!, 1 / (RRF_K + index + 1), 'vec')
            })
            degraded = false
          }
        } catch (error) {
          if (!isDimensionMismatch(error)) throw error
          if (!warnedDegradedRead) {
            warnedDegradedRead = true
            console.warn(message('store.embedderDimensionMismatch', {
              expected: storedDim ?? queryVector.length,
              found: queryVector.length,
            }))
          }
        }
      }

      // 排序 boost：RRF 融合分之上乘 recency 与 proof 因子（权重 0 时因子恒 1，退化为纯 RRF）。
      if (rankBoost.recencyWeight !== 0 || rankBoost.proofWeight !== 0) {
        const now = Date.now()
        for (const [id, info] of scores) {
          const row = getRow(id)
          if (row === undefined) continue
          const daysSince = Math.max(0, (now - row.last_accessed_at) / 86_400_000)
          const recency = 1 + rankBoost.recencyWeight * Math.max(0, 1 - daysSince / rankBoost.decayAfterDays)
          const proof = 1 + rankBoost.proofWeight * Math.log2(1 + row.access_count)
          info.score *= recency * proof
        }
      }

      // 关系一跳扩展：top 结果的 supports/refines/related 邻居，若 active 且未入结果则低权重引入。
      const sources = [...scores.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, limit)
      const viaEdgeOf = new Map<string, { from: MemoryId; type: MemoryEdge['type'] }>()
      if (sources.length > 0) {
        const scopes = JSON.stringify(query.scopes)
        const rooms = query.rooms?.length ? JSON.stringify(query.rooms) : null
        // 来源按得分从高到低。直接命中和重复目标不消耗名额，首次命中保留最高分来源。
        for (const [from, source] of sources) {
          const edges = sqlNeighbors.iterate(from, scopes, rooms, rooms) as Iterable<{ to_id: string; type: EngramEdgeType }>
          for (const edge of edges) {
            if (scores.has(edge.to_id)) continue
            scores.set(edge.to_id, { score: source.score * 0.5, via: source.via })
            viaEdgeOf.set(edge.to_id, { from: asMemoryId(from), type: edge.type })
            if (viaEdgeOf.size >= EXPANSION_LIMIT) break
          }
          if (viaEdgeOf.size >= EXPANSION_LIMIT) break
        }
      }

      // 排序截断。0.12.0 起命中不再强化（旧实现在这里 accessCount+1 / confidence+0.05 /
      // 刷新 last_accessed_at——曝光冒充反馈的自我强化环已拆除）：读取保持读取，
      // 曝光只落一条 search-exposure 审计行（见下）。
      const finalRows = [...scores.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, limit)
      const hits: SearchHit[] = []
      for (const [id, info] of finalRows) {
        const row = getRow(id)
        if (row === undefined) continue
        const viaEdge = viaEdgeOf.get(id)
        // 编码特异性线索（top5）：同房间相邻桩位——提取时重建编码情境（“它旁边挂着什么”）。
        const cueNeighbors = hits.length < 5 && row.slot_room !== null && row.slot_index !== null
          ? (sqlSlotNeighbors.all(row.slot_room, row.slot_index - 1, row.slot_index + 1, id, row.scope) as unknown as { id: string }[])
              .map(neighbor => asMemoryId(neighbor.id))
          : []
        // 实体标签（schema v10）：命中的记忆附上关联实体（id + 规范名），提取路径可沿实体展开。
        const entityRows = sqlEntityByNode.all(id) as unknown as EntityRow[]
        hits.push({
          record: rowToRecord(row),
          score: info.score,
          via: info.via,
          ...(viaEdge === undefined ? {} : { viaEdge }),
          ...(cueNeighbors.length === 0 ? {} : { cues: { neighbors: cueNeighbors } }),
          ...(entityRows.length === 0
            ? {}
            : { entities: entityRows.map(r => ({ id: asEntityId(r.id), name: r.name })) }),
        })
      }
      // 曝光审计：一次 search 一行（多查询是调用方的多次 search，各自成行——但都不再产生
      // 置信度副作用）。scores 以 id 为键，命中天然去重。detail 只含去重后的命中 id（排名序）
      // 与检索元数据；query 原文与命中正文都不落日志——前者只留 SHA-256 前 12 位摘要，
      // 足以在审计里关联「同一查询重复执行」，又不复制可读内容进 op_log。
      sqlLog.run(Date.now(), 'search-exposure', 'AUX', JSON.stringify({
        ids: hits.map(hit => String(hit.record.id)),
        scopes: query.scopes,
        limit,
        degraded,
        q: createHash('sha256').update(query.text).digest('hex').slice(0, 12),
      }))
      return { hits, degraded }
    },

    async timeline(query: TimelineQuery) {
      const limit = query.limit ?? 20
      const placeholders = query.scopes.map(() => '?').join(',')
      const where = `nodes.status = 'active' AND nodes.scope IN (${placeholders})
        AND (? IS NULL OR nodes.created_at >= ?) AND (? IS NULL OR nodes.created_at <= ?)
        AND (? IS NULL OR instr(nodes.content, ?) > 0)`
      const params: (string | number | null)[] = [
        ...query.scopes,
        query.since ?? null, query.since ?? null,
        query.until ?? null, query.until ?? null,
        query.topic ?? null, query.topic ?? null,
        limit,
      ]
      // order=tour：LEFT JOIN 巡游路线，按桩位顺序排（未上路线者 IS NULL 置后，按创建时间收尾）。
      const rows = query.order === 'tour'
        ? db.prepare(`SELECT nodes.* FROM nodes LEFT JOIN tour_routes ON tour_routes.node_id = nodes.id
            WHERE ${where} ORDER BY tour_routes.position IS NULL, tour_routes.position ASC, nodes.created_at DESC LIMIT ?`)
          .all(...params) as unknown as NodeRow[]
        : db.prepare(`SELECT nodes.* FROM nodes WHERE ${where} ORDER BY nodes.created_at DESC LIMIT ?`)
          .all(...params) as unknown as NodeRow[]
      return rows.map(rowToRecord)
    },

    async episodeTimeline(query: EpisodeTimelineQuery): Promise<EpisodeTimelineResult> {
      const limit = Math.max(1, Math.floor(query.limit ?? EPISODE_TIMELINE_LIMIT_DEFAULT))
      const placeholders = query.scopes.map(() => '?').join(',')
      // 时间邻近扩展模式：锚点不限 kind（事实/决策也可作锚），邻居只取 episode；
      // 窗口覆盖日期过滤（窗口语义下日期过滤只会截断扩展结果）。
      if (query.around !== undefined) {
        const anchorRow = getRow(query.around)
        if (anchorRow === undefined) throw new EngramError('NOT_FOUND', message('store.anchorNotFound', { id: query.around }))
        const window = Math.max(0, Math.floor(query.proximityMs ?? EPISODE_PROXIMITY_MS_DEFAULT))
        const rows = db.prepare(`SELECT * FROM nodes
            WHERE kind = 'episode' AND status = 'active' AND scope IN (${placeholders})
              AND id != ? AND created_at >= ? AND created_at <= ?
            ORDER BY created_at ASC LIMIT ?`)
          .all(...query.scopes, query.around, anchorRow.created_at - window, anchorRow.created_at + window, limit) as unknown as NodeRow[]
        return { groups: [], around: { anchor: rowToRecord(anchorRow), neighbors: rows.map(rowToRecord) } }
      }
      const params: (string | number | null)[] = [
        ...query.scopes,
        query.since ?? null, query.since ?? null,
        query.until ?? null, query.until ?? null,
        query.sessionId ?? null, query.sessionId ?? null,
        limit,
      ]
      const rows = db.prepare(`SELECT * FROM nodes
          WHERE kind = 'episode' AND status = 'active' AND scope IN (${placeholders})
            AND (? IS NULL OR created_at >= ?) AND (? IS NULL OR created_at <= ?)
            AND (? IS NULL OR source_session_id = ?)
          ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as unknown as NodeRow[]
      // 按来源会话分组：DESC 遍历后组内反转成升序；组按会话起点倒序（最新会话在前）。
      const bySession = new Map<string | null, MemoryRecord[]>()
      for (const row of rows) {
        const record = rowToRecord(row)
        const bucket = bySession.get(record.sourceSessionId)
        if (bucket === undefined) bySession.set(record.sourceSessionId, [record])
        else bucket.push(record)
      }
      const groups = [...bySession.entries()].map(([sessionId, episodesDesc]) => {
        const episodes = [...episodesDesc].reverse()
        return {
          sessionId,
          episodes,
          startedAt: episodes[0]!.createdAt,
          endedAt: episodes[episodes.length - 1]!.createdAt,
        }
      })
      groups.sort((a, b) => b.startedAt - a.startedAt)
      // 组头摘要：按会话 id 批量取（一次查询），命中的组带 summary（可选字段条件展开）。
      const sessionIds = groups.map(g => g.sessionId).filter((id): id is string => id !== null)
      const summaries = new Map<string, string>()
      if (sessionIds.length > 0) {
        const rows = sqlSessionSummaryMany.all(JSON.stringify(sessionIds)) as unknown as { session_id: string; summary: string }[]
        for (const row of rows) summaries.set(row.session_id, row.summary)
      }
      return {
        groups: groups.map(group => {
          const summary = group.sessionId === null ? undefined : summaries.get(group.sessionId)
          return { ...group, ...(summary === undefined ? {} : { summary }) }
        }),
      }
    },

    async setSessionSummary(sessionId: string, summary: string): Promise<void> {
      sqlSessionSummaryUpsert.run(sessionId, summary, Date.now())
      sqlLog.run(Date.now(), 'session-summary', sessionId, JSON.stringify({ length: summary.length }))
    },

    async getSessionSummary(sessionId: string): Promise<string | undefined> {
      const row = sqlSessionSummaryGet.get(sessionId) as unknown as { session_id: string; summary: string } | undefined
      return row?.summary
    },

    async recordInjection(input: InjectionSnapshotInput): Promise<InjectionSnapshot> {
      const id = randomUUID()
      const at = Date.now()
      sqlInjectionInsert.run(
        id,
        input.sessionId,
        input.packetHash,
        input.packet,
        JSON.stringify(input.memoryIds),
        input.hasCurated ? 1 : 0,
        input.compactionCount,
        at,
      )
      const row = sqlInjectionGet.get(id) as unknown as InjectionSnapshotDetailRow
      return { ...rowToInjectionHead(row), packet: row.packet }
    },

    async listInjections(filter: InjectionSnapshotFilter): Promise<readonly InjectionSnapshotHead[]> {
      const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)))
      const rows = filter.sessionId === undefined
        ? sqlInjectionList.all(limit)
        : sqlInjectionListSession.all(filter.sessionId, limit)
      return (rows as unknown as InjectionSnapshotRow[]).map(rowToInjectionHead)
    },

    async countInjections(filter: InjectionSnapshotFilter): Promise<number> {
      const row = filter.sessionId === undefined
        ? sqlInjectionCount.get()
        : sqlInjectionCountSession.get(filter.sessionId)
      return Number((row as { n: unknown }).n)
    },

    async getInjection(id: string): Promise<InjectionSnapshot | undefined> {
      const row = sqlInjectionGet.get(id) as unknown as InjectionSnapshotDetailRow | undefined
      return row === undefined ? undefined : { ...rowToInjectionHead(row), packet: row.packet }
    },

    async pruneInjections(olderThanMs: number): Promise<number> {
      // 与 pruneOps 同口径：olderThanMs 是绝对时间戳，衰减班车传入 pruneBefore。
      const result = sqlInjectionPrune.run(olderThanMs)
      return Number(result.changes)
    },

    async update(input: UpdateInput) {
      const old = getRow(input.id)
      if (old === undefined) throw new EngramError('NOT_FOUND', message('store.entryNotFound', { id: input.id }))
      const content = input.content.trim()
      if (content === '') throw new EngramError('EMPTY_CONTENT', message('store.contentEmpty'))
      const id = asMemoryId(randomUUID())
      const at = Date.now()
      withTransaction(() => {
        // 修订历史按稳定身份聚合：v15 起同一条逻辑记忆的完整链可查，不再只看相邻 revision。
        sqlRevisionInsert.run(input.id, old.memory_id, old.content, old.kind, old.importance, at)
        sqlSetStatus.run('archived', at, input.id)
        sqlLog.run(at, 'superseded', input.id, JSON.stringify({ supersededBy: id }))
        // 归档传播：证据死亡的信念 sources_json 反查扣源（#48）。
        detachArchivedEvidence([input.id])
        // 新 revision 继承稳定逻辑身份；宫殿仍为新版重新排桩/评分/排期。
        const imagery = input.imagery ?? jsonToImagery(old.imagery_json)
        const updateInput: WriteInput = { scope: input.scope, kind: input.kind, content, memoryId: asMemoryId(old.memory_id ?? input.id) }
        const automationFields = applyWriteAutomation(updateInput, id, at, imagery)
        insertRecord(
          id,
          { ...updateInput, ...automationFields },
          content,
          input.importance ?? old.importance,
          old.confidence,
          at,
          old.source_session_id,
          input.embedding === undefined ? old.embedding : input.embedding,
          imagery,
          'update',
        )
        sqlEdgeUpsert.run(id, input.id, 'supersedes', at)
      })
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async forget(id: MemoryId) {
      const row = getRow(id)
      if (row === undefined) throw new EngramError('NOT_FOUND', message('store.entryNotFound', { id }))
      bumpVectorMatrix()
      sqlSetStatus.run('forgotten', Date.now(), id)
      sqlLog.run(Date.now(), 'forget', id, null)
      // 归档传播：证据死亡的信念扣源/降级（#48）。
      detachArchivedEvidence([id])
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async forgetWithTombstone(id: MemoryId, tombstone: ForgettingTombstone) {
      const row = getRow(id)
      if (row === undefined) throw new EngramError('NOT_FOUND', message('store.entryNotFound', { id }))
      bumpVectorMatrix()
      const at = Date.now()
      // 墓志铭三问脱敏清洗（避免闭馆时把会话密钥一并封进 op_log）。
      const cleaned = {
        reason: tombstone.reason.trim().slice(0, 200),
        affects: tombstone.affects.trim().slice(0, 200),
        stillUseful: tombstone.stillUseful.trim().slice(0, 200),
      }
      sqlSetStatus.run('forgotten', at, id)
      sqlLog.run(at, 'forget', id, JSON.stringify({ tombstone: cleaned }))
      // 归档传播：证据死亡的信念扣源/降级（#48）。
      detachArchivedEvidence([id])
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async listForgottenWithTombs(limit: number): Promise<readonly ForgottenAuditRow[]> {
      const boundedLimit = Math.max(1, Math.min(limit, 200))
      const rows = db.prepare(`SELECT n.*, o.at AS forgotten_at, o.detail AS tombstone_json
        FROM nodes n
        INNER JOIN op_log o ON o.target_id = n.id AND o.op = 'forget'
        WHERE n.status = 'forgotten'
        ORDER BY o.seq DESC
        LIMIT ?`).all(boundedLimit) as unknown as (NodeRow & { forgotten_at: number; tombstone_json: string | null })[]
      return rows.map((row) => {
        let tombstone: ForgettingTombstone | null = null
        if (row.tombstone_json !== null) {
          try {
            const parsed = JSON.parse(row.tombstone_json) as { tombstone?: { reason?: unknown; affects?: unknown; stillUseful?: unknown } }
            const inner = parsed.tombstone
            if (inner !== undefined && typeof inner.reason === 'string') {
              tombstone = {
                reason: inner.reason,
                affects: typeof inner.affects === 'string' ? inner.affects : '',
                stillUseful: typeof inner.stillUseful === 'string' ? inner.stillUseful : '',
              }
            }
          } catch {
            tombstone = null
          }
        }
        const base = rowToRecord(row)
        return {
          id: base.id,
          scope: base.scope,
          kind: base.kind,
          content: base.content,
          importance: base.importance,
          lastAccessedAt: base.lastAccessedAt,
          tombstone,
          forgottenAt: row.forgotten_at,
        }
      })
    },

    async reportOutcome(id: MemoryId, outcome: MemoryOutcome) {
      // 奖励信号：success 提权 +0.05、failure 降权 -0.1（夹逼 0-1），软删/归档条目也接受回报（效果事实不因状态改变）。
      const row = getRow(id)
      if (row === undefined) return undefined
      // 参数依次：SET outcome、CASE 效果判断、WHERE id（CASE 与 SET 用同一 outcome 值）。
      sqlSetOutcome.run(outcome, outcome, id)
      sqlLog.run(Date.now(), 'outcome-report', id, outcome)
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async scheduleReview(id: MemoryId, grade: ReviewGrade) {
      const row = getRow(id)
      if (row === undefined) return undefined
      const now = Date.now()
      // 未排期过的条目从 SM-2 初始态起步（ease INITIAL_EASE / 间隔 0 / reps 0）。
      const current = rowToRecord(row).review ?? {
        nextReviewAt: null, easeFactor: INITIAL_EASE, intervalDays: 0, reps: row.review_reps ?? 0,
      }
      const next = nextSchedule(grade, current, now)
      sqlScheduleReview.run(next.nextReviewAt, next.easeFactor, next.intervalDays, next.reps, now, id)
      sqlLog.run(now, 'review-answer', id, JSON.stringify({ grade, nextIntervalDays: next.intervalDays }))
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async dueReviews(now: number, limit: number) {
      const rows = sqlDueReviews.all(now, Math.max(1, limit)) as unknown as NodeRow[]
      return rows.map(rowToRecord)
    },

    async slotCountsByRoom() {
      const rows = sqlSlotCounts.all() as unknown as { room: string; maxIndex: number; n: number }[]
      const result: Record<string, RoomState> = {}
      for (const row of rows) result[row.room] = { count: row.n, maxIndex: row.maxIndex }
      return result
    },

    async assignSlot(id: MemoryId, slot: Slot) {
      bumpVectorMatrix()
      sqlSetSlot.run(slot.room, slot.index, id)
      sqlLog.run(Date.now(), 'slot-assign', id, JSON.stringify(slot))
    },

    async backfillSlots(capacityNote: (room: string) => void) {
      // 存量排桩：只处理 active 且未排桩的条目（幂等，可重跑）；
      // 按 kind 分房、created_at 定序，与 save 时的实时排桩共用 assignSlot 规则。
      const rows = sqlUnslotted.all() as unknown as NodeRow[]
      if (rows.length === 0) return 0
      const now = Date.now()
      withTransaction(() => {
        const occupancy: Record<string, RoomState> = {}
        for (const row of sqlSlotCounts.all() as unknown as { room: string; maxIndex: number; n: number }[]) {
          occupancy[row.room] = { count: row.n, maxIndex: row.maxIndex }
        }
        for (const row of rows) {
          const { slot, openedNewRoom } = assignSlot(row.kind as MemoryRecord['kind'], occupancy)
          sqlSetSlot.run(slot.room, slot.index, row.id)
          // 巡游路线补登记：已在路线上的（重复跑）跳过。
          if (sqlRouteHas.get(row.id) === undefined) sqlRouteAppend.run(row.id)
          const state = occupancy[slot.room] ?? { count: 0, maxIndex: 0 }
          occupancy[slot.room] = { count: state.count + 1, maxIndex: Math.max(state.maxIndex, slot.index) }
          if (openedNewRoom) capacityNote(slot.room)
        }
        sqlLog.run(now, 'slot-backfill', 'BATCH', JSON.stringify({ assigned: rows.length }))
      })
      bumpVectorMatrix()
      return rows.length
    },

    async routeAppend(id: MemoryId) {
      sqlRouteAppend.run(id)
    },

    async routeHas(id: MemoryId) {
      return sqlRouteHas.get(id) !== undefined
    },

    async routeList() {
      const rows = sqlRouteList.all() as unknown as { position: number; node_id: string }[]
      return rows.map(row => ({ position: row.position, id: asMemoryId(row.node_id) }))
    },

    async listPlacards() {
      const rows = sqlListPlacards.all() as unknown as { room: string | null; caption: string | null }[]
      // caption 为 null 的铭牌（json 里 caption 字段为 null）不参与唯一性/差异化比较。
      return rows.filter((row): row is { room: string | null; caption: string } => typeof row.caption === 'string' && row.caption !== '')
    },

    async getProfileBlock(scope: EngramScope): Promise<ProfileBlock | undefined> {
      const row = sqlProfileBlockGet.get(scope) as unknown as { scope: string; content: string; version: number; updated_at: number } | undefined
      if (row === undefined) return undefined
      return { scope: row.scope as EngramScope, content: row.content, version: row.version, updatedAt: row.updated_at }
    },

    async saveProfileBlock(scope: EngramScope, expectedVersion: number | undefined, content: string, source: ProfileBlockVersion['source']): Promise<ProfileBlock> {
      if (content.trim() === '') throw new EngramError('EMPTY_CONTENT', message('store.profileContentEmpty'))
      const current = sqlProfileBlockGet.get(scope) as unknown as { version: number } | undefined
      // 乐观锁：未带版本仅允许首次创建；带版本必须与当前一致（并发编辑 loud 失败）。
      if (current === undefined && expectedVersion !== undefined) {
        throw new EngramError('VERSION_CONFLICT', message('store.profileBlockMissing', { scope, expected: String(expectedVersion) }))
      }
      if (current !== undefined && expectedVersion !== current.version) {
        throw new EngramError('VERSION_CONFLICT', message('store.profileVersionConflict', { scope, current: String(current.version), expected: String(expectedVersion) }))
      }
      const nextVersion = current === undefined ? 1 : current.version + 1
      const now = Date.now()
      // 版本行先落（rollback 数据源），再更新当前态；同一事务保证两表一致。
      withTransaction(() => {
        sqlProfileVersionInsert.run(scope, nextVersion, content, source, now)
        sqlProfileBlockUpsert.run(scope, content, nextVersion, now)
      })
      return { scope, content, version: nextVersion, updatedAt: now }
    },

    async listProfileBlockVersions(scope: EngramScope, limit: number): Promise<ProfileBlockVersion[]> {
      const rows = sqlProfileVersionsList.all(scope, Math.max(1, limit)) as unknown as
        { scope: string; version: number; content: string; source: string; at: number }[]
      return rows.map(row => ({
        scope: row.scope as EngramScope,
        version: row.version,
        content: row.content,
        source: row.source === 'rollback' ? 'rollback' : 'edit',
        at: row.at,
      }))
    },

    async getProfileBlockVersion(scope: EngramScope, version: number): Promise<ProfileBlockVersion | undefined> {
      const row = sqlProfileVersionGet.get(scope, version) as unknown as
        { scope: string; version: number; content: string; source: string; at: number } | undefined
      if (row === undefined) return undefined
      return {
        scope: row.scope as EngramScope,
        version: row.version,
        content: row.content,
        source: row.source === 'rollback' ? 'rollback' : 'edit',
        at: row.at,
      }
    },

    async restore(id: MemoryId) {
      const row = getRow(id)
      if (row === undefined) throw new EngramError('NOT_FOUND', message('store.entryNotFound', { id }))
      bumpVectorMatrix()
      const at = Date.now()
      withTransaction(() => {
        const memoryId = row.memory_id ?? row.id
        const siblings = sqlActiveMemorySiblings.all(memoryId, id) as unknown as { id: string }[]
        for (const sibling of siblings) {
          sqlSetStatus.run('archived', at, asMemoryId(sibling.id))
          sqlEdgeUpsert.run(id, sibling.id, 'supersedes', at)
        }
        sqlSetStatus.run('active', at, id)
        sqlLog.run(at, 'restore', id, JSON.stringify({ archivedRevisions: siblings.map(s => s.id) }))
      })
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async topActive(scope: EngramScope, n: number) {
      const rows = sqlTopActive.all(scope, n) as unknown as NodeRow[]
      return rows.map(rowToRecord)
    },

    async list(filter: ListFilter): Promise<ListResult> {
      const conds: string[] = ['scope = ?']
      const params: (string | number)[] = [filter.scope]
      if (filter.status !== undefined) { conds.push('status = ?'); params.push(filter.status) }
      if (filter.kind !== undefined) { conds.push('kind = ?'); params.push(filter.kind) }
      if (filter.q !== undefined && filter.q !== '') { conds.push('instr(content, ?) > 0'); params.push(filter.q) }
      // 脱敏标记过滤：标记格式由 redact.ts 固定（[REDACTED:<类型>]），LIKE 字面匹配。
      if (filter.redacted !== undefined) {
        conds.push(filter.redacted ? "content LIKE '%[REDACTED:%'" : "content NOT LIKE '%[REDACTED:%'")
      }
      // 复习队列到期筛选：谓词与 sqlDueReviews 逐字一致，SQL 直接筛——
      // 面板「加载更多」一次拉全量到期条目，不再被客户端前 50 条截断。
      if (filter.due === true) {
        conds.push("status = 'active' AND next_review_at IS NOT NULL AND next_review_at <= ?")
        params.push(Date.now())
      }
      const where = conds.join(' AND ')
      const total = (db.prepare(`SELECT COUNT(*) AS n FROM nodes WHERE ${where}`).get(...params) as unknown as { n: number }).n
      // sort=tour：LEFT JOIN 巡游路线，按桩位顺序排（未上路线者 IS NULL 置后，按创建时间收尾）。
      // 缺省排序 created_at 倒序；到期筛选时改按 next_review_at ASC（最逾期的在前，同 sqlDueReviews）。
      const rows = filter.sort === 'tour'
        ? db.prepare(`SELECT nodes.* FROM nodes LEFT JOIN tour_routes ON tour_routes.node_id = nodes.id
            WHERE ${where} ORDER BY tour_routes.position IS NULL, tour_routes.position ASC, created_at DESC LIMIT ? OFFSET ?`)
          .all(...params, filter.limit, filter.offset) as unknown as NodeRow[]
        : db.prepare(`SELECT * FROM nodes WHERE ${where} ORDER BY ${filter.due === true ? 'next_review_at ASC' : 'created_at DESC'} LIMIT ? OFFSET ?`)
          .all(...params, filter.limit, filter.offset) as unknown as NodeRow[]
      return { records: rows.map(rowToRecord), total }
    },

    async review(id: MemoryId): Promise<ReviewView | undefined> {
      const row = getRow(id)
      if (row === undefined) return undefined
      const operations = sqlOpLogById.all(id, REVIEW_LOG_LIMIT) as unknown as { at: number; op: string; target_id: string; detail: string | null }[]
      const revisions = sqlRevisionsById.all(row.memory_id ?? row.id) as unknown as { content: string; kind: string; importance: number; superseded_at: number }[]
      return {
        record: rowToRecord(row),
        ...edgeGroups(id),
        revisions: revisions.map(rev => ({ content: rev.content, kind: rev.kind, importance: rev.importance, supersededAt: rev.superseded_at })),
        operations: operations.map(op => ({ at: op.at, op: op.op, targetId: op.target_id, detail: op.detail })),
      }
    },

    async recentOps(limit: number) {
      const rows = sqlRecentOps.all(Math.max(1, limit)) as unknown as { at: number; op: string; target_id: string; detail: string | null }[]
      return rows.map(op => ({ at: op.at, op: op.op, targetId: op.target_id, detail: op.detail }))
    },

    async countOps(sinceMs: number) {
      const rows = sqlCountOps.all(sinceMs) as unknown as { op: string; n: number }[]
      const counts: Record<string, number> = {}
      for (const row of rows) counts[row.op] = row.n
      return counts
    },

    async countOpsByDay(sinceMs: number, untilMs: number, ops: readonly string[]) {
      // op 列表由调用方给常量集合（非用户输入），占位符按长度展开安全。
      // 按 UTC 天整数分组（at / 86400000 截断）；本地日界在调用方用 UTC 正午法折算——
      // SQL 里掺时区偏移会在夏令时切换日产生 ±1h 的错桶（审计 N1 对抗审查 P2-5）。
      const placeholders = ops.map(() => '?').join(', ')
      const rows = db.prepare(`SELECT at / 86400000 AS utcDay, COUNT(*) AS n FROM op_log
        WHERE at >= ? AND at <= ? AND op IN (${placeholders}) GROUP BY utcDay`)
        .all(sinceMs, untilMs, ...ops) as unknown as { utcDay: number; n: number }[]
      return rows.map(row => ({ utcDay: Number(row.utcDay), count: row.n }))
    },

    async pruneOps(olderThanMs: number, keepOps: readonly string[]) {
      const placeholders = keepOps.map(() => '?').join(', ')
      const result = db.prepare(`DELETE FROM op_log WHERE at < ? AND op NOT IN (${placeholders})`)
        .run(olderThanMs, ...keepOps)
      return Number(result.changes)
    },

    async stats(): Promise<StoreStats> {
      const statusRows = sqlCountBy.all() as unknown as { status: string; n: number }[]
      const kindRows = sqlCountKind.all() as unknown as { kind: string; n: number }[]
      const edgeCount = (sqlCountEdges.get() as unknown as { n: number }).n
      const opCount = (sqlCountOpLog.get() as unknown as { n: number }).n
      const byStatus: Record<string, number> = { active: 0, archived: 0, forgotten: 0 }
      for (const row of statusRows) byStatus[row.status] = row.n
      const byKind: Record<string, number> = {}
      for (const row of kindRows) byKind[row.kind] = row.n
      const active = byStatus.active ?? 0
      const archived = byStatus.archived ?? 0
      const forgotten = byStatus.forgotten ?? 0
      const total = active + archived + forgotten
      return {
        total,
        active,
        archived,
        forgotten,
        redacted: (sqlCountRedacted.get() as unknown as { n: number }).n,
        byKind,
        edges: edgeCount,
        opLogCount: opCount,
        signalRatio: total === 0 ? 0 : active / total,
      }
    },

    async corridorGraph(options: CorridorGraphOptions): Promise<CorridorGraphData> {
      const statuses = [...new Set(options.statuses)]
      const limit = Math.max(0, Math.floor(options.limit))
      if (statuses.length === 0) return { nodes: [], edges: [], total: 0 }
      const statusesJson = JSON.stringify(statuses)
      const total = (sqlCorridorCount.get(statusesJson) as unknown as { n: number }).n
      if (total === 0 || limit === 0) return { nodes: [], edges: [], total }
      const rows = sqlCorridorNodes.all(statusesJson, limit) as unknown as {
        id: string
        scope: string
        kind: string
        status: string
        importance: number
        confidence: number
        content_head: string
      }[]
      const nodes: CorridorNode[] = rows.map(row => ({
        id: asMemoryId(row.id),
        scope: row.scope as EngramScope,
        kind: row.kind as EngramKind,
        status: row.status as EngramStatus,
        importance: row.importance,
        confidence: row.confidence,
        // substr(content, 1, 41) 对任意 Unicode（含代理对 emoji）均与全文 .length > 40 截断等价。
        title: row.content_head.length > 40 ? `${row.content_head.slice(0, 40)}…` : row.content_head,
      }))
      if (nodes.length === 0) return { nodes, edges: [], total }
      const idsJson = JSON.stringify(nodes.map(node => node.id))
      const edgeRows = sqlCorridorEdges.all(idsJson, idsJson) as unknown as {
        from_id: string
        to_id: string
        type: string
        created_at: number
      }[]
      const edges: MemoryEdge[] = edgeRows.map(edge => ({
        from: asMemoryId(edge.from_id),
        to: asMemoryId(edge.to_id),
        type: edge.type as MemoryEdge['type'],
        createdAt: edge.created_at,
      }))
      return { nodes, edges, total }
    },

    async exportAll(): Promise<ExportData> {
      const records = (sqlAllNodes.all() as unknown as NodeRow[]).map(rowToRecord)
      const edgeRows = sqlAllEdges.all() as unknown as { from_id: string; to_id: string; type: string; created_at: number }[]
      const entities = (sqlEntityAll.all() as unknown as EntityRow[]).map(entityRowToRecord)
      return {
        exportedAt: Date.now(),
        records,
        edges: edgeRows.map(edge => ({ from: asMemoryId(edge.from_id), to: asMemoryId(edge.to_id), type: edge.type as MemoryEdge['type'], createdAt: edge.created_at })),
        entities,
      }
    },

    async importPreview(data: ExportData): Promise<ImportPreview> {
      const classified = classifyForImport(data.records ?? [])
      const importable = new Set(classified.filter(c => c.classification === 'new').map(c => c.record.id))
      const storeIds = existingEndpoints(data.edges ?? [], importable)
      let edgesDangling = 0
      for (const edge of data.edges ?? []) {
        if (!(storeIds.has(edge.from) || importable.has(edge.from))) { edgesDangling++; continue }
        if (!(storeIds.has(edge.to) || importable.has(edge.to))) edgesDangling++
      }
      let entitiesNew = 0
      let entitiesMerged = 0
      for (const entity of data.entities ?? []) {
        if (sqlEntityGet.get(entity.id) === undefined) entitiesNew++
        else entitiesMerged++
      }
      return {
        entries: classified.map(c => ({
          id: c.record.id,
          kind: c.record.kind,
          status: c.record.status,
          content: c.content,
          classification: c.classification,
          ...(c.duplicateOf === undefined ? {} : { duplicateOf: c.duplicateOf }),
        })),
        edgesTotal: (data.edges ?? []).length,
        edgesDangling,
        entitiesNew,
        entitiesMerged,
      }
    },

    async importData(data: ExportData, options: ImportOptions = {}): Promise<ImportResult> {
      const classified = classifyForImport(data.records ?? [])
      const selected = options.selectedIds === undefined ? undefined : new Set(options.selectedIds)
      const eligible = classified.filter(c => {
        if (selected !== undefined && !selected.has(c.record.id)) return false
        if (c.classification === 'new') return true
        if (c.classification !== 'duplicate') return false
        // 内容全等且 id 空闲的重复在 keepDuplicates 下放行；id 被占用的重复是同一备份回灌，永不重复插入。
        return options.keepDuplicates === true && getRow(c.record.id) === undefined
      })
      const importedIds = new Set(eligible.map(c => c.record.id))
      const storeIds = existingEndpoints(data.edges ?? [], importedIds)
      const entityRows = data.entities ?? []
      let edgesLinked = 0
      let edgesDangling = 0
      let entitiesNew = 0
      let entitiesMerged = 0
      const at = Date.now()
      withTransaction(() => {
        for (const c of eligible) {
          const r = c.record
          const review = r.review
          sqlImportInsert.run(
            r.id, r.memoryId ?? r.id, r.scope, r.kind, c.content, clampUnit(r.importance, 0.5), clampUnit(r.confidence, 0.5), r.status,
            r.createdAt, r.lastAccessedAt, r.accessCount,
            r.sourceSessionId ?? null, r.sourceRound ?? null, r.sourceSeq ?? null,
            null, r.outcome ?? null, imageryToJson(r.imagery),
            r.slot?.room ?? null, r.slot?.index ?? null, r.imageryScore ?? null,
            review?.nextReviewAt ?? null, review?.easeFactor ?? null, review?.intervalDays ?? null, review?.reps ?? null,
          )
          sqlFtsInsert.run(r.id, tokenizeForFts(c.content))
          // 已有桩位的导入记录不会经过 backfillSlots，随插入按导入顺序追加到固定路线。
          if (r.slot !== undefined && sqlRouteHas.get(r.id) === undefined) sqlRouteAppend.run(r.id)
        }
        for (const edge of data.edges ?? []) {
          if (!(storeIds.has(edge.from) || importedIds.has(edge.from))) { edgesDangling++; continue }
          if (!(storeIds.has(edge.to) || importedIds.has(edge.to))) { edgesDangling++; continue }
          sqlEdgeUpsert.run(edge.from, edge.to, edge.type, edge.createdAt)
          edgesLinked++
        }
        for (const entity of entityRows) {
          const row = sqlEntityGet.get(entity.id) as unknown as EntityRow | undefined
          if (row === undefined) {
            const aliases = [...new Set(entity.aliases)].map(a => a.trim()).filter(a => a !== '')
            sqlEntityInsert.run(entity.id, entity.name, entity.kind, JSON.stringify(aliases), entity.createdAt, entity.updatedAt)
            entitiesNew++
            continue
          }
          const merged = [...new Set([...entityRowToRecord(row).aliases, ...entity.aliases])]
            .map(a => a.trim()).filter(a => a !== '')
          sqlImportEntityAliases.run(JSON.stringify(merged), at, entity.id)
          entitiesMerged++
        }
        if (eligible.length > 0 || (data.edges ?? []).length > 0) {
          bumpVectorMatrix()
          sqlLog.run(at, 'import', 'BATCH', JSON.stringify({
            imported: eligible.length, edges: edgesLinked, dangling: edgesDangling, exportedAt: data.exportedAt,
          }))
        }
      })
      return {
        imported: eligible.length,
        importedIds: eligible.map(c => c.record.id),
        skippedDuplicates: classified.filter(c => c.classification === 'duplicate').length
          - eligible.filter(c => c.classification === 'duplicate').length,
        conflicts: classified.filter(c => c.classification === 'conflict').length,
        edgesLinked,
        edgesDangling,
        entitiesNew,
        entitiesMerged,
      }
    },

    get embeddingDimension() {
      return currentDimension()
    },

    async attachEmbeddings(entries: readonly { readonly id: MemoryId; readonly embedding: Float32Array }[]): Promise<number> {
      let attached = 0
      try {
        withTransaction(() => {
          // 先取写锁再核对维度，既防止筛选后换维，也避免读事务升级时跳过 busy_timeout。
          currentDimension()
          for (const entry of entries) {
            // import/backfill 与其余写路径同闸：维度一致 + 分量有限（审计 N9——此前这里
            // 绕过 guardDimension，换模型后写进混维度向量，检索从此静默降级纯关键词）。
            guardDimension(entry.embedding)
            const result = sqlImportAttachEmbedding.run(vecToBlob(entry.embedding), entry.id)
            attached += Number(result.changes)
          }
        }, 'BEGIN IMMEDIATE')
      } catch (error) {
        // guard 在事务内推进了维度画像而事务回滚了写入：回滚后画像必须跟着回滚，
        // 否则空库上半批贴入失败会让内存里留下没人支撑的维度，后续写入全被拒。
        storedDim = computeStoredDim()
        throw error
      }
      // 逐条 attach 同样可能改变库的有效维度画像（空库首嵌），与其他写路径同规重算。
      storedDim = computeStoredDim()
      bumpVectorMatrix()
      return attached
    },

    async vectorsFor(ids: readonly MemoryId[]): Promise<ReadonlyMap<MemoryId, Float32Array>> {
      const vectors = new Map<MemoryId, Float32Array>()
      for (const id of ids) {
        if (vectors.has(id)) continue
        // id 取稳定逻辑身份：优先按 memory_id 定位（active 修订优先），退回按 revision id 直查；
        // 条目缺位或无向量时静默缺位——调用方把「没向量」当「不可比较」处理。
        const row = (sqlGetMemory.get(id) ?? sqlGet.get(id)) as unknown as NodeRow | undefined
        // 长度非 4 倍数的 BLOB（损坏行）不进结果：blobToVec 读它会抛 RangeError，
        // 而其余读向量的地方（向量池、打包矩阵）都用同一口径过滤——审计 N10 就是
        // 为这个立的：一个坏行不该让整条检索链路报错。
        if (row?.embedding != null
          && row.embedding.byteLength >= Float32Array.BYTES_PER_ELEMENT
          && row.embedding.byteLength % Float32Array.BYTES_PER_ELEMENT === 0) {
          vectors.set(id, blobToVec(row.embedding))
        }
      }
      return vectors
    },

    async rewriteVectors(targets: readonly VectorTarget[]): Promise<number> {
      let written = 0
      withTransaction(() => {
        for (const target of targets) {
          guardFiniteVector(target.embedding)
          const result = statementForVector(target.table, target.vector).run(vecToBlob(target.embedding), target.id)
          written += Number(result.changes)
        }
      })
      // 转换后库里已经是新维度：缓存必须跟着重算，否则后续写入会拿旧维度去对，
      // 把「刚转成 384 维的库」判成 512 维的库并拒绝写入（EMBEDDER_DIMENSION_MISMATCH）。
      storedDim = computeStoredDim()
      bumpVectorMatrix()
      return written
    },

    async decay(options: DecayOptions) {
      const cutoff = Date.now() - options.olderThanDays * 86_400_000
      // 先取本次将归档的 id（与 sqlDecay 同判准），归档后做证据死亡传播（#48）。
      const victims = (sqlDecayVictims.all(options.importanceBelow, cutoff) as unknown as { id: string }[]).map(row => row.id)
      const result = sqlDecay.run(options.importanceBelow, cutoff)
      const changed = Number(result.changes)
      if (changed > 0) {
        bumpVectorMatrix()
        sqlLog.run(Date.now(), 'decay', 'BATCH', JSON.stringify({ archived: changed }))
        // 归档传播：证据死亡的信念扣源/降级（#48）。
        detachArchivedEvidence(victims)
      }
      return changed
    },

    async findContradictions(embedding: Float32Array, limit = 3) {
      // 与检索同一打包矩阵（user+project 掩码，无房间过滤）；坏行不进池，超限回落流式扫。
      const matrix = vectorMatrix()
      if (matrix === undefined) return []
      if (matrix === 'overflow') {
        const pool = db.prepare(`SELECT * FROM nodes WHERE status = 'active' AND embedding IS NOT NULL AND LENGTH(embedding) % ${Float32Array.BYTES_PER_ELEMENT} = 0 AND scope IN ('user','project')`).all() as unknown as NodeRow[]
        return pool
          .map(row => ({ row, sim: cosine(embedding, blobToVec(row.embedding!)) }))
          .filter(entry => entry.sim >= CONTRADICTION_COSINE)
          .sort((a, b) => b.sim - a.sim)
          .slice(0, limit)
          .map(entry => rowToRecord(entry.row))
      }
      if (embedding.length !== matrix.dim) {
        throw new EngramError('EMBEDDER_DIMENSION_MISMATCH', message('store.embedderDimensionMismatch', { expected: matrix.dim, found: embedding.length }))
      }
      const queryUnit = unit(embedding)
      const hits: { index: number; sim: number }[] = []
      for (let i = 0; i < matrix.ids.length; i += 1) {
        if (matrix.scopeIdx[i]! > 1) continue // 只比 user/project，与旧行为一致。
        const sim = dotAt(matrix, i, queryUnit)
        if (sim >= CONTRADICTION_COSINE) hits.push({ index: i, sim })
      }
      hits.sort((a, b) => b.sim - a.sim)
      return hits.slice(0, limit)
        .map(hit => getRow(matrix.ids[hit.index]!))
        .filter((row): row is NodeRow => row !== undefined)
        .map(row => rowToRecord(row))
    },

    async listContradictions(limit: number) {
      const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)))
      const rows = sqlContradictions.all(boundedLimit) as unknown as { from_id: string; to_id: string; created_at: number }[]
      const result: { first: MemoryRecord; second: MemoryRecord; createdAt: number }[] = []
      for (const row of rows) {
        const first = getRow(row.from_id)
        const second = getRow(row.to_id)
        if (first === undefined || second === undefined) continue
        result.push({ first: rowToRecord(first), second: rowToRecord(second), createdAt: row.created_at })
      }
      return result
    },

    async resolveContradiction(input: {
      firstId: MemoryId
      secondId: MemoryId
      action: 'dismiss' | 'forget-loser'
      loserId?: MemoryId
    }) {
      const forward = sqlContradictionPair.get(input.firstId, input.secondId, input.secondId, input.firstId) as unknown as
        | { from_id: string; to_id: string; created_at: number }
        | undefined
      if (forward === undefined) throw new EngramError('NOT_FOUND', message('store.entryNotFound', { id: input.firstId }))
      const at = Date.now()
      // 遗留自环（开库清理前登记的旧引用）：两侧是同一条记忆，「输家」无处可寻——
      // 两个动作都只删边，不遗忘任何节点，dismiss 也不给它造 related 自环。
      if (forward.from_id === forward.to_id) {
        sqlEdgeDelete.run(forward.from_id, forward.to_id, 'contradicts')
        sqlLog.run(at, 'governance', 'AUX', JSON.stringify({
          action: input.action, selfLoop: true, from: forward.from_id, to: forward.to_id,
        }))
        return input.action === 'dismiss' ? { dismissed: true } : { dismissed: false }
      }
      if (input.action === 'dismiss') {
        withTransaction(() => {
          // 改判保留方向语义（from 是当初的“新声明”），只替换边类型，不凭空造第三条记忆。
          sqlEdgeDelete.run(forward.from_id, forward.to_id, 'contradicts')
          sqlEdgeUpsert.run(forward.from_id, forward.to_id, 'related', at)
          sqlLog.run(at, 'governance', 'AUX', JSON.stringify({
            action: 'dismiss',
            from: forward.from_id,
            to: forward.to_id,
          }))
        })
        return { dismissed: true }
      }
      const loser = input.loserId === undefined ? undefined : getRow(input.loserId)
      if (loser === undefined
        || (loser.id !== forward.from_id && loser.id !== forward.to_id)) {
        throw new EngramError('NOT_FOUND', message('store.entryNotFound', { id: input.loserId ?? input.firstId }))
      }
      // 不走 this.forget：对象字面量自引用在接口推断下不稳定；直接复用同一软删/证据死亡语义。
      bumpVectorMatrix()
      sqlSetStatus.run('forgotten', at, loser.id)
      sqlLog.run(at, 'forget', loser.id, null)
      detachArchivedEvidence([loser.id])
      return { dismissed: false, forgotten: rowToRecord(sqlGet.get(loser.id) as unknown as NodeRow) }
    },

    async linkEdge(from: MemoryId, to: MemoryId, type: EngramEdgeType) {
      // 一条记忆不能与自身构成任何关系：自环边只会让治理界面把记忆与自己判成矛盾。
      if (from === to) return
      sqlEdgeUpsert.run(from, to, type, Date.now())
    },

    async nearestNeighbor(embedding: Float32Array) {
      // 与 findContradictions 同一池口径（active 且有向量的 user/project 行），不夹阈值、保留相似度。
      const matrix = vectorMatrix()
      if (matrix === undefined) return undefined
      if (matrix === 'overflow') {
        const pool = db.prepare(`SELECT * FROM nodes WHERE status = 'active' AND embedding IS NOT NULL AND LENGTH(embedding) % ${Float32Array.BYTES_PER_ELEMENT} = 0 AND scope IN ('user','project')`).all() as unknown as NodeRow[]
        let best: { row: NodeRow; sim: number } | undefined
        for (const row of pool) {
          const sim = cosine(embedding, blobToVec(row.embedding!))
          if (best === undefined || sim > best.sim) best = { row, sim }
        }
        return best === undefined ? undefined : { record: rowToRecord(best.row), similarity: best.sim }
      }
      if (embedding.length !== matrix.dim) {
        throw new EngramError('EMBEDDER_DIMENSION_MISMATCH', message('store.embedderDimensionMismatch', { expected: matrix.dim, found: embedding.length }))
      }
      const queryUnit = unit(embedding)
      let best: { index: number; sim: number } | undefined
      for (let i = 0; i < matrix.ids.length; i += 1) {
        if (matrix.scopeIdx[i]! > 1) continue
        const sim = dotAt(matrix, i, queryUnit)
        if (best === undefined || sim > best.sim) best = { index: i, sim }
      }
      const row = best === undefined ? undefined : getRow(matrix.ids[best.index]!)
      return row === undefined || best === undefined ? undefined : { record: rowToRecord(row), similarity: best.sim }
    },

    async reinforce(id: MemoryId, note: string) {
      if (sqlGet.get(id) === undefined) return undefined
      // 真实反馈路径：复述并入才强化（accessCount+1 / confidence+0.05 / 刷新最近访问）。
      // 与 search 的曝光行互不相干——曝光永不调用本语句。
      bumpVectorMatrix()
      sqlReinforce.run(Date.now(), id)
      sqlLog.run(Date.now(), 'write-merge', id, note)
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async supersedeMany(input: WriteInput, oldIds: readonly MemoryId[]) {
      // oldIds 为空时与 write 等价（insertRecord + 0 次归档循环），不走 this 引用。
      const content = input.content.trim()
      if (content === '') throw new EngramError('EMPTY_CONTENT', message('store.contentEmpty'))
      const id = asMemoryId(randomUUID())
      const at = Date.now()
      withTransaction(() => {
        // 蒸馏产物是新高层规律：与 write 同一套排桩/评分/排期自动化。
        const automationFields = applyWriteAutomation(input, id, at, input.imagery)
        insertRecord(id, { ...input, ...automationFields }, content, input.importance ?? 0.5, input.confidence ?? 0.5, at, input.sourceSessionId ?? null, input.embedding ?? null, input.imagery, 'distill')
        for (const oldId of oldIds) {
          sqlSetStatus.run('archived', at, oldId)
          sqlEdgeUpsert.run(id, oldId, 'supersedes', at)
        }
        // 归档传播：证据死亡的信念扣源/降级（#48）。
        detachArchivedEvidence(oldIds)
      })
      return rowToRecord(sqlGet.get(id) as unknown as NodeRow)
    },

    async resolveEntities(mentions: readonly EntityMention[]): Promise<readonly EntityRecord[]> {
      if (mentions.length === 0) return []
      const at = Date.now()
      const result: EntityRecord[] = []
      withTransaction(() => {
        // 全量加载建归一化索引：实体词典量级为个人记忆库规模（百级），全表扫比逐名查询简单且够快。
        const byKey = new Map<string, EntityRecord>()
        for (const row of sqlEntityAll.all() as unknown as EntityRow[]) {
          const entity = entityRowToRecord(row)
          byKey.set(normalizeEntityName(entity.name), entity)
          for (const alias of entity.aliases) {
            const aliasKey = normalizeEntityName(alias)
            if (aliasKey !== '' && !byKey.has(aliasKey)) byKey.set(aliasKey, entity)
          }
        }
        for (const mention of mentions) {
          const name = mention.name.trim()
          if (name === '') throw new EngramError('EMPTY_ENTITY_NAME', message('store.entityNameEmpty'))
          const key = normalizeEntityName(name)
          const hit = byKey.get(key)
          if (hit !== undefined) {
            // 复用既有实体并刷新 updated_at：词典列表按「最近提及」倒序展示。
            sqlEntityTouch.run(at, hit.id)
            result.push(hit)
            continue
          }
          // 新建：别名去空去重；别名键若已被其他实体占用则不登记（first wins，不做合并）。
          const aliases = [...new Set((mention.aliases ?? []).map(a => a.trim()).filter(a => a !== ''))]
          const entity: EntityRecord = {
            id: asEntityId(randomUUID()),
            name,
            kind: mention.kind,
            aliases,
            createdAt: at,
            updatedAt: at,
          }
          sqlEntityInsert.run(entity.id, entity.name, entity.kind, JSON.stringify(aliases), at, at)
          byKey.set(key, entity)
          for (const alias of aliases) {
            const aliasKey = normalizeEntityName(alias)
            if (aliasKey !== '' && !byKey.has(aliasKey)) byKey.set(aliasKey, entity)
          }
          result.push(entity)
        }
      })
      return result
    },

    async linkNodeEntities(nodeId: MemoryId, entityIds: readonly EntityId[]) {
      withTransaction(() => {
        for (const entityId of entityIds) sqlNodeEntityInsert.run(String(nodeId), String(entityId))
      })
    },

    async entitiesOfNodes(nodeIds: readonly MemoryId[]): Promise<ReadonlyMap<MemoryId, readonly EntityRecord[]>> {
      const map = new Map<MemoryId, EntityRecord[]>()
      for (const nodeId of nodeIds) {
        const rows = sqlEntityByNode.all(String(nodeId)) as unknown as EntityRow[]
        if (rows.length > 0) map.set(nodeId, rows.map(entityRowToRecord))
      }
      return map
    },

    async listEntities(filter: EntityListFilter): Promise<EntityListResult> {
      const conditions: string[] = []
      const params: (string | number)[] = []
      if (filter.kind !== undefined) {
        conditions.push('kind = ?')
        params.push(filter.kind)
      }
      if (filter.q !== undefined && filter.q !== '') {
        // q 对 name 与 aliases_json（JSON 数组文本）做 LIKE 子串匹配；转义 LIKE 通配符。
        conditions.push("name LIKE ? ESCAPE '\\' OR aliases_json LIKE ? ESCAPE '\\'")
        const pattern = `%${filter.q.replace(/[\\%_]/g, c => `\\${c}`)}%`
        params.push(pattern, pattern)
      }
      const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
      const total = (db.prepare(`SELECT COUNT(*) AS n FROM entities${where}`).get(...params) as unknown as { n: number }).n
      const rows = db.prepare(`SELECT * FROM entities${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
        .all(...params, filter.limit, filter.offset) as unknown as EntityRow[]
      const counts = new Map<string, number>(
        (sqlEntityMemoryCounts.all() as unknown as { id: string; n: number }[]).map(r => [r.id, r.n]),
      )
      return {
        items: rows.map(row => ({ entity: entityRowToRecord(row), memoryCount: counts.get(row.id) ?? 0 })),
        total,
      }
    },

    async entityDetail(id: EntityId, memoryLimit: number): Promise<EntityDetail | undefined> {
      const row = sqlEntityGet.get(String(id)) as unknown as EntityRow | undefined
      if (row === undefined) return undefined
      const memories = (sqlEntityMemories.all(String(id), memoryLimit) as unknown as NodeRow[]).map(rowToRecord)
      return { entity: entityRowToRecord(row), memories }
    },

    async writeFacts(inputs: readonly FactWriteInput[]): Promise<readonly FactRecord[]> {
      const now = Date.now()
      return inputs.map(input => {
        const id = asFactId(randomUUID())
        const validAt = input.validAt ?? now
        withTransaction(() => {
          // 软失效链：replaces 指向存在的事实时才失效它（引用可能过期，过期按无取代写入）。
          if (input.replaces !== undefined
            && (sqlFactGet.get(String(input.replaces)) as unknown as FactRow | undefined) !== undefined) {
            sqlFactInvalidate.run(now, id, now, String(input.replaces))
          }
          sqlFactInsert.run(id, String(input.entityId), input.content, validAt,
            input.sourceNodeId === undefined ? null : String(input.sourceNodeId), now, now)
        })
        return {
          id,
          entityId: input.entityId,
          content: input.content,
          validAt,
          invalidAt: null,
          replacedBy: null,
          sourceNodeId: input.sourceNodeId ?? null,
          createdAt: now,
          updatedAt: now,
        }
      })
    },

    async factsOfEntity(filter: FactListFilter): Promise<FactListResult> {
      const conditions = ['entity_id = ?']
      const params: (string | number)[] = [String(filter.entityId)]
      // includeInvalid 优先于 asOf：全链视图本意就是展示完整历史（含失效链）。
      if (!filter.includeInvalid) {
        if (filter.asOf !== undefined) {
          conditions.push('valid_at <= ? AND (invalid_at IS NULL OR invalid_at > ?)')
          params.push(filter.asOf, filter.asOf)
        } else {
          conditions.push('invalid_at IS NULL')
        }
      }
      const where = ` WHERE ${conditions.join(' AND ')}`
      const total = (db.prepare(`SELECT COUNT(*) AS n FROM facts${where}`).get(...params) as unknown as { n: number }).n
      const rows = db.prepare(`SELECT * FROM facts${where} ORDER BY valid_at DESC LIMIT ? OFFSET ?`)
        .all(...params, filter.limit, filter.offset) as unknown as FactRow[]
      return { items: rows.map(factRowToRecord), total }
    },

    async createObservation(input: ObservationWriteInput): Promise<ObservationRecord> {
      const id = asObservationId(randomUUID())
      const now = Date.now()
      // 证据 id 去重（保留首次出现顺序）；空证据不允许建信念（调用方也应拦截，此处兜底 loud）。
      const sourceIds = [...new Set(input.sourceIds.map(String))].map(asMemoryId)
      if (sourceIds.length === 0) throw new EngramError('BAD_INPUT', message('store.observationEvidenceRequired'))
      if (input.embedding !== undefined) guardDimension(input.embedding)
      const stored = input.embedding === undefined ? null : vecToBlob(input.embedding)
      withTransaction(() => {
        sqlObservationInsert.run(
          id, input.scope, input.belief, JSON.stringify(sourceIds.map(String)), sourceIds.length,
          stored, now, now, now,
        )
      })
      return {
        id,
        scope: input.scope,
        belief: input.belief,
        status: 'active',
        sourceIds,
        proofCount: sourceIds.length,
        createdAt: now,
        updatedAt: now,
        lastValidatedAt: now,
      }
    },

    async refineObservation(id: ObservationId, belief: string, addSourceIds: readonly MemoryId[], embedding?: Float32Array) {
      const existing = sqlObservationGet.get(String(id)) as unknown as ObservationRow | undefined
      if (existing === undefined) return undefined
      const merged = [...new Set([
        ...observationRowToRecord(existing).sourceIds.map(String),
        ...addSourceIds.map(String),
      ])].map(asMemoryId)
      const now = Date.now()
      if (embedding !== undefined) guardDimension(embedding)
      const stored = embedding === undefined ? null : vecToBlob(embedding)
      withTransaction(() => {
        sqlObservationUpdate.run(
          belief, 'active', JSON.stringify(merged.map(String)), merged.length,
          stored, now, now, String(id),
        )
      })
      return observationRowToRecord(sqlObservationGet.get(String(id)) as unknown as ObservationRow)
    },

    async markObservationStale(id: ObservationId) {
      const existing = sqlObservationGet.get(String(id)) as unknown as ObservationRow | undefined
      if (existing === undefined) return undefined
      sqlObservationMarkStale.run(String(id))
      return observationRowToRecord(sqlObservationGet.get(String(id)) as unknown as ObservationRow)
    },

    async confirmObservation(id: ObservationId) {
      const existing = sqlObservationGet.get(String(id)) as unknown as ObservationRow | undefined
      if (existing === undefined) return undefined
      const now = Date.now()
      sqlObservationSetStatus.run('active', now, now, String(id))
      return observationRowToRecord(sqlObservationGet.get(String(id)) as unknown as ObservationRow)
    },

    async refuteObservation(id: ObservationId) {
      const existing = sqlObservationGet.get(String(id)) as unknown as ObservationRow | undefined
      if (existing === undefined) return undefined
      const now = Date.now()
      // refuted 是终态审计标记：updated_at 刷新（列表排序可察），last_validated_at 保留为上次成立时间。
      withTransaction(() => {
        sqlObservationRefute.run(now, String(id))
      })
      return observationRowToRecord(sqlObservationGet.get(String(id)) as unknown as ObservationRow)
    },

    async listObservations(filter: ObservationListFilter): Promise<readonly ObservationRecord[]> {
      const offset = Math.max(0, filter.offset ?? 0)
      if (filter.status === undefined) {
        const rows = db.prepare('SELECT * FROM observations ORDER BY proof_count DESC, updated_at DESC LIMIT ? OFFSET ?')
          .all(filter.limit, offset) as unknown as ObservationRow[]
        return rows.map(observationRowToRecord)
      }
      const rows = db.prepare('SELECT * FROM observations WHERE status = ? ORDER BY proof_count DESC, updated_at DESC LIMIT ? OFFSET ?')
        .all(filter.status, filter.limit, offset) as unknown as ObservationRow[]
      return rows.map(observationRowToRecord)
    },

    async nearestObservation(embedding: Float32Array) {
      const rows = sqlObservationActiveVectors.all() as unknown as ObservationRow[]
      let best: ObservationRow | undefined
      let bestSim = 0
      for (const row of rows) {
        if (row.embedding === null) continue
        const sim = cosine(embedding, blobToVec(row.embedding))
        if (sim > bestSim) {
          bestSim = sim
          best = row
        }
      }
      return best === undefined ? undefined : { record: observationRowToRecord(best), similarity: bestSim }
    },

    async audit(op: string, targetId: string, detail: string | null) {
      // lastInsertRowid = op_log.seq（seq 是 INTEGER PRIMARY KEY AUTOINCREMENT，即 rowid 别名）：
      // 「这条操作排在所有更早的操作之后」由它给出，比毫秒时间戳精确。
      const result = sqlLog.run(Date.now(), op, targetId, detail)
      return Number(result.lastInsertRowid)
    },

    async countOpsSince(seq: number) {
      const rows = sqlCountOpsSince.all(seq) as unknown as { op: string; n: number }[]
      const counts: Record<string, number> = {}
      for (const row of rows) counts[row.op] = row.n
      return counts
    },

    async latestAuditSeq(op: string) {
      const row = sqlLatestAuditSeq.get(op) as unknown as { s: number | null } | undefined
      return row?.s == null ? undefined : Number(row.s)
    },

    async hasAudit(op: string, detail: string, options?: { readonly target?: string; readonly excludeTarget?: string }) {
      if (options?.target !== undefined) {
        if (options.excludeTarget !== undefined && options.target === options.excludeTarget) return false
        return sqlHasAuditWithTarget.get(op, detail, options.target) !== undefined
      }
      if (options?.excludeTarget !== undefined) {
        return sqlHasAuditExcludingTarget.get(op, detail, options.excludeTarget) !== undefined
      }
      return sqlHasAudit.get(op, detail) !== undefined
    },

    async listAuditDetails(op: string) {
      return (sqlListAudit.all(op) as unknown as { detail: string }[]).map(row => row.detail)
    },

    async clearAudit(op: string, detail: string) {
      sqlClearAudit.run(op, detail)
    },

    async logSize() {
      const row = sqlLogSize.get() as { rows: number; bytes: number }
      return { rows: Number(row.rows), bytes: Number(row.bytes) }
    },

    async clearLog(keepOps: readonly string[]) {
      const before = Number((sqlLogCount.get() as { n: number }).n)
      if (keepOps.length === 0) {
        sqlPurgeLog.run()
      } else {
        // Список опов фиксирован вызывающим (не пользовательский ввод), поэтому
        // подстановка плейсхолдеров по длине безопасна.
        const placeholders = keepOps.map(() => '?').join(', ')
        db.prepare(`DELETE FROM op_log WHERE op NOT IN (${placeholders})`).run(...keepOps)
      }
      const deleted = before - Number((sqlLogCount.get() as { n: number }).n)
      // Место освобождает только VACUUM: без него файл остаётся прежнего размера.
      // Занятая другим процессом база просто не сожмётся — размер покажет панель.
      //
      // Две особенности WAL-режима, из-за которых очистка прежде УВЕЛИЧИВАла размер:
      //  1) VACUUM пишет пересобранную базу в -wal, а главный файл не усекает —
      //     сумма db+wal+shm на диске растёт вместо того, чтобы падать;
      //  2) запускать вакуум, когда удалять нечего, незачем: он только раздувает -wal.
      // Поэтому вакуум — только когда реально что-то удалили, а следом TRUNCATE-
      // checkpoint: освобождённые страницы возвращаются в главный файл, -wal
      // обнуляется, и панель наконец показывает честный размер (проверено на
      // реальной базе: 6.82 МБ → 0.38 МБ).
      let vacuumed = false
      if (deleted > 0) {
        try {
          db.exec('VACUUM')
          vacuumed = true
        } catch {
          vacuumed = false
        }
      }
      // TRUNCATE-checkpoint не ждёт закрытия соединений: главный файл усекается
      // до логического размера, -wal обнуляется. busy=1 — база занята чужим
      // читателем, тогда усечения не будет, и панель покажет это честно.
      let checkpointed = false
      try {
        const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined
        checkpointed = row !== undefined && Number(row.busy ?? 0) === 0
      } catch {
        checkpointed = false
      }
      return { deleted, vacuumed, checkpointed }
    },

    async writeMeta(key: string, value: string) {
      sqlWriteMeta.run(key, value)
    },

    async purge() {
      withTransaction(() => {
        sqlPurgeNodes.run()
        sqlPurgeEdges.run()
        sqlPurgeFts.run()
        sqlPurgeLog.run()
        sqlPurgeRoutes.run()
        sqlPurgeProfileBlocks.run()
        sqlPurgeProfileVersions.run()
        sqlPurgeSessionSummaries.run()
        sqlPurgeNodeEntities.run()
        sqlPurgeEntities.run()
        sqlPurgeFacts.run()
        sqlPurgeObservations.run()
      })
      storedDim = undefined
      // purge 清了 op_log：向量矩阵的 gen（MAX(seq)）会倒退，但为防旧 gen 撞新序号，显式失效。
      bumpVectorMatrix()
    },

    async close() {
      db.close()
    },
  }
  // 测试观测点（非枚举：不进 JSON/日志/浅拷贝）：向量矩阵实际打包次数。断言
  // 「两次检索只打包一次」这类缓存行为用——生产代码不得读取。
  Object.defineProperty(store, '__vectorMatrixPacks', {
    get: () => vectorMatrixPacks,
    enumerable: false,
  })
  return store
}
