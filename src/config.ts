/**
 * 插件 Config：所有部署可变项集中于此，禁止在实现里内嵌默认值。
 * @module @kenz1117/dsh-engram/config
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'

import { isLanguageCode, resolveLanguage, type EngramLanguage, type LanguageSetting } from './i18n/language.ts'
import { legacyJevFields, noteLegacyJevFields } from './jev/stale.ts'
import { ENGRAM_TOOL_NAMES, isEngramToolName } from './tools/names.ts'

/**
 * 宿主数据根目录：`$DSH_HOME`，缺省 `~/.dsh`。
 *
 * 契约抄自宿主的 `@deepseek-ai/dsh-home-paths`（resolveDshHome）：显式值 > `$DSH_HOME`
 * > `~/.dsh`；空白或只有空格的 `$DSH_HOME` 视同未设置（否则 home 会被解析成当前目录）。
 * 插件不直接依赖那个包——它是可选 peer，缺了不能让插件起不来；语义保持一致即可。
 * @param env - 环境变量映射（默认 `process.env`）。
 * @returns 绝对路径形式的数据根目录。
 */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.DSH_HOME
  const home = fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.dsh')
  return resolve(home)
}

/** 旧库迁移策略：默认自动迁移，可选择保留待人工确认。 */
export type LegacyMigrationPolicy = 'eager' | 'conservative'

/** 自动摄取档位：off 关闭；light 只读用户消息（每轮≤2 条）；eager 用户+助手消息（每轮≤5 条）。 */
export type IngestModeConfig = 'off' | 'light' | 'eager'

/** 信念巩固档位：off 仅允许手动 engram_reflect；suggest 会话结束只登记待巩固；auto 会话结束后自动巩固。 */
export type ReflectModeConfig = 'off' | 'suggest' | 'auto'
/** 管理面板 API 的访问面：loopback 仅回环（默认）；lan 额外放行私网（RFC1918/ULA/链路本地）。 */
export type PanelAccessConfig = 'loopback' | 'lan'

/**
 * 可信主机名条目的主机名部分：IPv6 字面量带方括号时整体去括号，裸 IPv6（多冒号、
 * 无方括号）整体是字面量，其余在「末冒号后是纯数字端口」时才去端口。
 *
 * 与 `routes.ts` 的 `hostNameOf` 同口径——配置侧与请求侧必须用同一套解析，
 * 否则 `[::1]:3080` 这类条目在名单里匹配不上请求头。
 */
export function stripHostPort(entry: string): string {
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']')
    return end === -1 ? entry.slice(1) : entry.slice(1, end)
  }
  const colon = entry.lastIndexOf(':')
  if (colon === -1) return entry
  return /^\d+$/.test(entry.slice(colon + 1)) ? entry.slice(0, colon) : entry
}

/**
 * 归一化反代场景的可信主机名名单：去空白、去端口、转小写，丢弃空项与非字符串。
 *
 * 返回 `ReadonlySet`：守卫每请求都要查一次，集合比逐项比较快，也杜绝调用方误改。
 * 匹配为**精确主机名**，不支持后缀或通配——`evil.com` 永远满足不了 `trusted.com`。
 * @param hosts - 配置里声明的原始名单；`undefined` / 非数组 → 空集（与历史版本行为一致）。
 * @returns 归一化后的主机名集合。
 */
export function normalizeTrustedHosts(hosts: readonly string[] | undefined): ReadonlySet<string> {
  const set = new Set<string>()
  if (!Array.isArray(hosts)) return set
  for (const raw of hosts) {
    if (typeof raw !== 'string') continue
    const name = stripHostPort(raw.trim()).toLowerCase()
    if (name !== '') set.add(name)
  }
  return set
}

/**
 * 嵌入后端。
 *
 * `local` — 包内模型，离线推理，数据不出机。
 * `remote` — OpenAI 兼容端点；既可以是公开的嵌入服务，也可以是局域网内的推理
 * 服务器，因此「本地/远程」由 baseUrl 的取值界定，而不是单独的档位。
 */
export type EmbedderKind = 'local' | 'remote'

/**
 * Jev 裁决通道协议。
 *
 * `systemone` — 私有 System One 端点：POST `{baseURL}/systemone`，请求体
 * state/questions（问题以 `type: 'noul'` 提问），响应 `{answers:{qid:{noul}}}`。
 * 仅 Jev 系模型懂这套协议，模型筛选带 /jev/i 前缀。
 *
 * `chat` — 任何 OpenAI 兼容 chat completions 端点：POST `{baseURL}/chat/completions`，
 * 裁决问题作为普通 prompt 发出（要求只回 JSON 的裁判说明 + 输出契约
 * `{"answers":{"<qid>":{"p":<0-1>}}}`），客户端做容错解析。普通聊天模型即可充当
 * 裁决者，模型无需 jev 前缀。
 *
 * 两协议的 endpoint 覆写与同源守卫（宿主凭据只发往提供商 baseURL 同源）一致。
 */
export type JevProtocol = 'systemone' | 'chat'

/** 把 token 归并成单个向量的方式。bge-m3 与同族模型需要 cls。 */
export type EmbedderPooling = 'mean' | 'cls'

/** 嵌入器子配置：本地模型或远程端点（二者互斥）。 */
export interface EmbedderConfig {
  /** 后端；默认 local——旧版本的行为原样保留。 */
  kind?: EmbedderKind
  /** local：模型标识 — явное переопределение поверх привязок языка；по умолчанию модель берётся из реестра. */
  localModel?: string
  /** local：способ сведения токенов — явное переопределение поверх каталога моделей. */
  localPooling?: EmbedderPooling
  /** remote：模型标识，原样传给服务端（例如 text-embedding-3-small）。 */
  model?: string
  /** remote：端点根地址含版本号，例如 https://api.example.com/v1。 */
  baseUrl?: string
  /** remote：直接写在配置里的 Bearer 密钥——与 jev.apiKey 同一做法。 */
  apiKey?: string
  /** remote：存放密钥的环境变量名；已设置的变量优先于 apiKey。 */
  apiKeyEnv?: string
  /** remote：单次请求的文本条数上限；默认 32。 */
  batchSize?: number
  /** remote：单次请求的超时毫秒数；默认 30000。 */
  timeoutMs?: number
}

/** 闭馆整理（后台巡检）子配置：启动轮何时跑、要不要跑。 */
export interface ConsolidationConfig {
  /** 是否做闭馆整理（归档 + 合并）；默认 true。 */
  enabled?: boolean
  /**
   * 启动后延后多久跑第一轮整理（毫秒）；默认 60000。
   * 0 = 立即（旧的阻塞行为：整理在挂载那一刻就占住宿主主线程，#64）。
   */
  startupDelayMs?: number
}

/** Jev System One 模型子配置：DEFER 模糊带自动裁决与矛盾边确认；默认关闭时四态判定保持纯规则。 */
export interface JevConfig {
  /** 是否启用 Jev 裁决；默认 false。 */
  enabled?: boolean
  /** Провайдер DSH (ключ в `providers` плагина `llm-pi-ai`): адрес и ключ берутся у хоста. */
  provider?: string
  /** Модель провайдера (id из его списка моделей); принадлежность Jev проверяется тестом связи. */
  model?: string
  /** Полный адрес эндпоинта System One; пусто = вывести шаблоном из baseURL провайдера. */
  endpoint?: string
  /**
   * 裁决通道协议；默认 systemone（行为不变）。chat = 标准 OpenAI 兼容
   * chat completions：端点按提供商推导为 `{baseURL}/chat/completions`，裁决问题
   * 作为普通 prompt 发出、解析 JSON 概率，模型无需 jev 前缀。
   */
  protocol?: JevProtocol
  /** 单次裁决请求的超时毫秒数；默认 3000。 */
  timeoutMs?: number
  /** 模糊带裁决：Noul 概率高于该值判「同一条」并自动 merge；默认 0.85。 */
  deferMergeAbove?: number
  /** 模糊带裁决：Noul 概率低于该值判「不同条」并放行 accept；默认 0.15。 */
  deferAcceptBelow?: number
  /** 矛盾确认：Noul 概率达到该值才建立 contradicts 边，低于则放弃建边；默认 0.8。 */
  contradictMinProbability?: number
}

/**
 * 插件配置。
 *
 * 新增/改名/调整默认值的键时，**同步更新** `docs/config-reference.md`（配置速查表，
 * 逐键说明默认值与取值范围）与 `docs/glossary.md`（界面术语 → 底层字段对照）——
 * 这两份是使用者查配置与术语的权威索引，漏更会让它们与代码对不上（#61 由来）。
 */
export interface EngramConfig {
  /** 两个 SQLite 分库与嵌入模型缓存的根目录；默认 `~/.dsh/engram`。 */
  dbDir?: string
  /** 旧库迁移策略：默认 eager 自动迁移；conservative 保留旧库待人工确认。 */
  legacyMigration?: LegacyMigrationPolicy
  /** 会话开始是否注入用户级画像摘要；默认 true。 */
  injectProfile?: boolean
  /** 画像注入的最大条数；默认 8。 */
  profileTopN?: number
  /** 嵌入模型缓存目录；默认 `<dbDir>/models`。 */
  modelCacheDir?: string
  /** 嵌入模型下载端点；默认 huggingface.co，网络受限环境配镜像（如 https://hf-mirror.com）。 */
  hfEndpoint?: string
  /** 自动摄取档位；默认 off（显式开启才写库）。 */
  ingest?: IngestModeConfig
  /** 实时自动摄取（含会话摘要与遗留 pending 重放）是否包含子代理会话（origin=subagent）；默认 false。不影响显式历史回填。 */
  ingestIncludeSubagents?: boolean
  /** 信念自动巩固档位；默认 off。suggest/auto 会话结束后触发，复用 provider/model 辅助路由。 */
  reflect?: ReflectModeConfig
  /** 蒸馏/摄取覆盖路由的 provider；必须与 model 成对提供。 */
  provider?: string
  /** 蒸馏/摄取覆盖路由的 model；必须与 provider 成对提供。 */
  model?: string
  /** 衰减：最近访问超过该天数才可能被归档；默认 30。 */
  decayAfterDays?: number
  /** 衰减：importance 低于该值才可能被归档；默认 0.3。 */
  decayImportanceBelow?: number
  /** 画像注入的 token 预算（估算 ceil(len/4)）；默认 1024。 */
  injectTokenBudget?: number
  /** 画像分级递减预算：首条正文字符数；默认 160。 */
  injectItemBudgetStart?: number
  /** 画像分级递减预算：逐条递减系数（0.5-1）；默认 0.9。 */
  injectItemBudgetDecay?: number
  /** 画像分级递减预算：单条正文字符下限；默认 24。 */
  injectItemBudgetFloor?: number
  /** 证据门收尾提醒：会话存在未判定检索批次时在下一步开始前注入提醒；默认 true。 */
  assessReminder?: boolean
  /** reflect: suggest 时，会话开始提醒 agent 调用 engram_reflect 整理待巩固的记忆；默认 true。 */
  reflectReminder?: boolean
  /** 检索排序 recency 因子权重（0 关闭）；默认 0.2。 */
  rankRecencyWeight?: number
  /** 检索排序 proof 因子权重（0 关闭）；默认 0.1。 */
  rankProofWeight?: number
  /** engram_search 是否用辅助 LLM 把查询改写为 ≤3 个互补查询再做 RRF 融合；默认 true。改写失败自动降级单查询。 */
  queryRewrite?: boolean
  /** 写入时自动排桩（房间 + 桩位号）并登记固定巡游路线；默认 true。false 时桩位/路线完全由调用方显式指定。 */
  autoSlot?: boolean
  /** 新记忆是否进入 SM-2 间隔重复调度（初始 1 天后到期）；默认 true。false 时复习队列恒空、decay 行为同旧版。 */
  reviewScheduling?: boolean
  /**
   * Окно смены языка дворца, в секундах: сколько даётся на собранное условие — выбрать
   * язык, снять предохранитель, нажать «Выполнить». Отсчёт идёт с первого из трёх
   * событий; окно истекло — выбор возвращается к языку баз, предохранитель встаёт.
   *
   * Настройка, а не константа в коде: пользователь просил менять её без пересборки
   * («минута это много, 30 сек» — и это его решение, а не наше). Значение читает и
   * панель (отсчёт и подпись), и сервер (проверка собранного условия при запросе).
   * По умолчанию 30.
   */
  palaceChangeWindowSec?: number
  /** 历史回填默认规则：时间窗天数，0 = 不限；默认 7。 */
  historyBackfillDays?: number
  /** 历史回填默认规则：单个会话最多摄取轮数；默认 20。 */
  historyBackfillMaxTurnsPerSession?: number
  /** 历史回填上限：单次运行的总轮数硬上限（面板/工具参数只能调低）；默认 200。 */
  historyBackfillMaxTotalTurns?: number
  /** 历史回填默认规则：是否包含子代理会话（origin=subagent）；默认 false。 */
  historyBackfillIncludeSubagents?: boolean
  /** 历史回填默认规则：是否包含种子会话（isSeeded）；默认 false。 */
  historyBackfillIncludeSeeded?: boolean
  /** 历史回填默认规则：是否包含无 cwd 的会话（无法归属项目分库）；默认 false。 */
  historyBackfillIncludeNoCwd?: boolean
  /** 管理面板 API 的访问面：默认 loopback（行为不变）；lan 放行私网 peer（手机/无头服务器场景，#49）。 */
  panelAccess?: PanelAccessConfig
  /**
   * 反向代理场景下额外信任的精确主机名（如 `['dsh.example.com']`），默认空。
   *
   * 代理原样保留浏览器 `Host` 时，peer socket 已是回环，但 Host 是公网域名——
   * 只认回环字面量的守卫会让面板 API 整片 403。本名单只放宽「纵深防御」的
   * Host/Origin 那一层：peer socket 校验是强制的，不受本字段影响。
   */
  trustedHosts?: readonly string[]
  /** 闭馆整理子配置：启动轮延后多少毫秒跑、要不要跑（#64）。 */
  consolidation?: ConsolidationConfig
  /** Jev System One 裁决子配置；默认关闭（纯规则四态判定，行为与旧版一致）。 */
  jev?: JevConfig
  /** 嵌入器：本地离线模型或远程 OpenAI 兼容端点；默认 local。 */
  embedder?: EmbedderConfig
  /**
   * Язык дворца: на нём плагин говорит сам — имена комнат, сообщения инструментов,
   * системные инструкции модели. «auto» — решения ещё нет: язык берётся из системы.
   * В рантайме поле приходит живой ссылкой (volatile) и меняется без перемонтирования;
   * интерфейс панели настраивается отдельно, средствами DSH.
   */
  language?: LanguageSetting | { get(): LanguageSetting }
  /**
   * Слова-метки секретов, добавленные пользователем. Дополняют наборы языкового пакета
   * и действуют **всегда**, независимо от языка: пользователь добавляет их как раз потому,
   * что пакета не хватило. Пробельные строки отбрасываются.
   */
  redactWords?: string[]
  /**
   * Инструменты, которые нужно зарегистрировать (белый список, #65).
   *
   * Схема инструментов — постоянная стоимость: зарегистрированные описания
   * видны в каждом запросе. Не записан = все; пустой массив = не регистрировать
   * ничего; список = только перечисленные.
   */
  tools?: string[]
}

/** 历史回填规则（面板/工具可在默认值之上按次调整；总轮数受硬上限约束）。 */
export interface ResolvedHistoryRules {
  /** 时间窗天数；0 = 不限。 */
  readonly days: number
  /** 单个会话最多摄取轮数。 */
  readonly maxTurnsPerSession: number
  /** 单次运行总轮数硬上限。 */
  readonly maxTotalTurns: number
  /** 是否包含子代理会话。 */
  readonly includeSubagents: boolean
  /** 是否包含种子会话。 */
  readonly includeSeeded: boolean
  /** 是否包含无 cwd 会话。 */
  readonly includeNoCwd: boolean
}

/** 解析后的 Jev 子配置（默认值已落地，实现不再判空）。 */
export interface ResolvedJevConfig {
  readonly enabled: boolean
  /** Выбранный провайдер DSH; undefined = не выбран, Jev молча уходит в чистые правила. */
  readonly provider: string | undefined
  readonly model: string | undefined
  /** Адрес эндпоинта из настроек; undefined = вывести шаблоном из провайдера. */
  readonly endpoint: string | undefined
  /** 通道协议（默认 systemone；chat = OpenAI 兼容 chat completions）。 */
  readonly protocol: JevProtocol
  readonly timeoutMs: number
  readonly deferMergeAbove: number
  readonly deferAcceptBelow: number
  readonly contradictMinProbability: number
}

/** 解析后的闭馆整理子配置（默认值已落地）。 */
export interface ResolvedConsolidationConfig {
  /** 是否做闭馆整理。 */
  readonly enabled: boolean
  /** 启动后延后多久跑第一轮（毫秒）；0 = 立即。 */
  readonly startupDelayMs: number
}

/** 解析后的嵌入器子配置（默认值已落地）。 */
export interface ResolvedEmbedderConfig {
  readonly kind: EmbedderKind
  /** Явное переопределение модели из настроек; undefined — взять из реестра по языку. */
  readonly localModel: string | undefined
  /** Явное переопределение сведения токенов; undefined — взять из каталога моделей. */
  readonly localPooling: EmbedderPooling | undefined
  /** 远程端点；kind=local 时为 undefined。 */
  readonly remote: {
    readonly model: string
    readonly baseUrl: string
    readonly apiKey: string | undefined
    readonly apiKeyEnv: string | undefined
    readonly batchSize: number
    readonly timeoutMs: number
  } | undefined
}

/** 解析后的完整配置（显式默认值集中在此一步，实现不再 `?? 默认`）。 */
export interface ResolvedEngramConfig {
  readonly dbDir: string
  /** 宿主数据根目录（`$DSH_HOME`，缺省 `~/.dsh`）——面板据此判断数据目录是否在 home 之下。 */
  readonly dshHome: string
  /** 数据目录是否由配置显式指定（显式值优先于任何默认与收编）。 */
  readonly dbDirExplicit: boolean
  /** 旧默认目录（`~/.dsh/engram`）：DSH_HOME 迁移后，这里可能还留着上一份库。 */
  readonly legacyDbDir: string
  readonly legacyMigration: LegacyMigrationPolicy
  readonly injectProfile: boolean
  readonly profileTopN: number
  readonly modelCacheDir: string
  readonly hfEndpoint: string | undefined
  readonly ingest: IngestModeConfig
  /** 实时自动摄取（含会话摘要与遗留 pending 重放）是否包含子代理会话；与历史回填过滤独立。 */
  readonly ingestIncludeSubagents: boolean
  readonly reflect: ReflectModeConfig
  /** 成对校验后的路由覆盖；undefined = 从会话日志解析路由。 */
  readonly routeOverride: { readonly provider: string; readonly model: string } | undefined
  readonly decayAfterDays: number
  readonly decayImportanceBelow: number
  readonly injectTokenBudget: number
  readonly injectItemBudgetStart: number
  readonly injectItemBudgetDecay: number
  readonly injectItemBudgetFloor: number
  readonly assessReminder: boolean
  readonly reflectReminder: boolean
  readonly rankRecencyWeight: number
  readonly rankProofWeight: number
  readonly queryRewrite: boolean
  readonly autoSlot: boolean
  readonly reviewScheduling: boolean
  /** 管理面板 API 的访问面（默认 loopback；lan 放行私网 peer 与字面 IP Host/Origin）。 */
  readonly panelAccess: PanelAccessConfig
  /**
   * 已归一化的可信主机名集合（反代场景）；默认空集 = 行为与历史版本完全一致。
   * 与 {@link panelAccess} 正交：两种档位都叠加这份名单，peer socket 校验始终强制。
   */
  readonly trustedHosts: ReadonlySet<string>
  /** 闭馆整理子配置（默认已落地；启动轮默认延后 60s，#64）。 */
  readonly consolidation: ResolvedConsolidationConfig
  /**
   * Окно собранного условия смены языка дворца, в секундах. Читают оба: панель считает
   * по нему отсчёт, сервер — принимает ли он запрос смены языка (окно истекло — отказ).
   */
  readonly palaceChangeWindowSec: number
  /** 历史回填默认规则（历史会话 → 记忆宫殿的一次性/按需回填）。 */
  readonly historyBackfill: ResolvedHistoryRules
  /** Jev System One 裁决子配置（默认关闭）。 */
  readonly jev: ResolvedJevConfig
  /** 解析后的嵌入器子配置。 */
  readonly embedder: ResolvedEmbedderConfig
  /** Язык вывода серверной половины (после разворачивания «auto» в язык системы). */
  readonly language: EngramLanguage
  /**
   * Что стояло в настройке до разворачивания: `auto`, конкретный язык или ничего.
   * Нужен, чтобы отличить «язык дворца уже определён» от «ещё не определён»:
   * `auto` — это не язык дворца, а отсутствие решения.
   */
  readonly languageSetting: LanguageSetting | undefined
  /** Слова пользователя для вычистки секретов (действуют поверх языковых наборов). */
  readonly redactWords: readonly string[]
  /**
   * Инструменты для регистрации (белый список, #65); undefined = все.
   * Список пустой = не регистрировать ничего.
   */
  readonly tools: readonly string[] | undefined
}

/** 合法配置键集合（未知键 loud 失败）。 */
const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'legacyMigration', 'dbDir', 'injectProfile', 'profileTopN', 'modelCacheDir', 'hfEndpoint',
  'ingest', 'ingestIncludeSubagents', 'reflect', 'provider', 'model', 'decayAfterDays', 'decayImportanceBelow',
  'injectTokenBudget', 'injectItemBudgetStart', 'injectItemBudgetDecay', 'injectItemBudgetFloor',
  'rankRecencyWeight', 'rankProofWeight', 'queryRewrite',
  'autoSlot', 'reviewScheduling', 'assessReminder', 'reflectReminder', 'palaceChangeWindowSec', 'panelAccess', 'trustedHosts',
  'consolidation',
  'historyBackfillDays', 'historyBackfillMaxTurnsPerSession', 'historyBackfillMaxTotalTurns',
  'historyBackfillIncludeSubagents', 'historyBackfillIncludeSeeded', 'historyBackfillIncludeNoCwd',
  'jev', 'embedder', 'language', 'redactWords', 'tools',
])

const INGEST_MODES: ReadonlySet<string> = new Set(['off', 'light', 'eager'])
const REFLECT_MODES: ReadonlySet<string> = new Set(['off', 'suggest', 'auto'])

/** `embedder` 块的键：未知键按错误处理，而不是静默忽略。 */
const EMBEDDER_KEYS: ReadonlySet<string> = new Set([
  'kind', 'localModel', 'localPooling', 'model', 'baseUrl', 'apiKey', 'apiKeyEnv', 'batchSize', 'timeoutMs',
])

/** `consolidation` 块的键：未知键按错误处理，而不是静默忽略。 */
const CONSOLIDATION_KEYS: ReadonlySet<string> = new Set(['enabled', 'startupDelayMs'])

/** Schemastery 校验面（cordis.yml 读取时校验）。 */
export const Config: z<EngramConfig> = z.object({
  dbDir: z.string(),
  legacyMigration: z.string() as unknown as z<LegacyMigrationPolicy>,
  injectProfile: z.boolean(),
  profileTopN: z.number().step(1).min(1).max(64),
  modelCacheDir: z.string(),
  hfEndpoint: z.string(),
  ingest: z.string() as unknown as z<IngestModeConfig>,
  ingestIncludeSubagents: z.boolean(),
  reflect: z.string() as unknown as z<ReflectModeConfig>,
  provider: z.string(),
  model: z.string(),
  decayAfterDays: z.number().step(1).min(1).max(3650),
  decayImportanceBelow: z.number().min(0).max(1),
  injectTokenBudget: z.number().step(1).min(128).max(8192),
  injectItemBudgetStart: z.number().step(1).min(40).max(2000),
  injectItemBudgetDecay: z.number().min(0.5).max(1),
  injectItemBudgetFloor: z.number().step(1).min(8).max(200),
  rankRecencyWeight: z.number().min(0).max(2),
  rankProofWeight: z.number().min(0).max(2),
  queryRewrite: z.boolean(),
  autoSlot: z.boolean(),
  reviewScheduling: z.boolean(),
  panelAccess: z.string() as unknown as z<PanelAccessConfig>,
  trustedHosts: z.array(z.string()) as unknown as z<readonly string[]>,
  consolidation: z.object({
    enabled: z.boolean(),
    startupDelayMs: z.number().step(1).min(0).max(86_400_000),
  }) as unknown as z<ConsolidationConfig>,
  palaceChangeWindowSec: z.number().step(1).min(5).max(600),
  assessReminder: z.boolean(),
  reflectReminder: z.boolean(),
  historyBackfillDays: z.number().step(1).min(0).max(3650),
  historyBackfillMaxTurnsPerSession: z.number().step(1).min(1).max(500),
  historyBackfillMaxTotalTurns: z.number().step(1).min(1).max(5000),
  historyBackfillIncludeSubagents: z.boolean(),
  historyBackfillIncludeSeeded: z.boolean(),
  historyBackfillIncludeNoCwd: z.boolean(),
  jev: z.object({
    enabled: z.boolean(),
    provider: z.string(),
    model: z.string(),
    endpoint: z.string(),
    protocol: z.string(),
    timeoutMs: z.number().step(1).min(1000).max(60000),
    deferMergeAbove: z.number().min(0.5).max(1),
    deferAcceptBelow: z.number().min(0).max(0.5),
    contradictMinProbability: z.number().min(0.5).max(1),
  }) as unknown as z<JevConfig>,
  embedder: z.object({
    kind: z.string(),
    localModel: z.string(),
    localPooling: z.string(),
    model: z.string(),
    baseUrl: z.string(),
    apiKey: z.string(),
    apiKeyEnv: z.string(),
    batchSize: z.number().step(1).min(1).max(256),
    timeoutMs: z.number().step(1).min(1000).max(600000),
  }) as unknown as z<EmbedderConfig>,
  // volatile: язык дворца меняется на ходу, без перемонтирования плагина
  // (загрузчик коммитит новое значение в живую ссылку и шлёт loader/volatile-update).
  language: z.string().volatile() as unknown as z<LanguageSetting | { get(): LanguageSetting }>,
  redactWords: z.array(z.string()),
  // `tools` — белый список регистрируемых инструментов (#65). Семантика трёх
  // состояний: ключа нет = все; пустой массив = никто; список = только эти.
  // schemastery по умолчанию ставит для массива `[]`, и «ключа нет» слилось бы с
  // «пустым списком» — default(undefined) возвращает различию.
  tools: z.array(z.string()).default(undefined as unknown as string[]),
})

/**
 * Прочитать значение `language` из любого вида, в котором оно приходит:
 * загрузчик отдаёт volatile-поле ссылкой (`{ get() }`), а тесты и обычный конфиг — строкой.
 * @param value - ссылка на volatile-поле, строка или ничего.
 * @returns Настройка языка в том виде, в каком её записал пользователь.
 */
export function readLanguageSetting(
  value: LanguageSetting | { get(): LanguageSetting } | undefined,
): LanguageSetting | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  const live = (value as { get?: () => LanguageSetting }).get
  return typeof live === 'function' ? value.get() : undefined
}

/**
 * 显式 resolve 步骤：默认值只在唯一的此处落地，非法值 loud 失败。
 * @param config - cordis.yml 传入的未校验配置。
 * @returns 完整解析配置。
 * @throws 未知键、ingest/reflect/panelAccess 档位非法、provider/model 只给其一、decay/预算/排序权重/历史回填规则越界时抛错。
 */
export function resolveConfig(config: EngramConfig = {}): ResolvedEngramConfig {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`dsh-engram: unknown config key "${key}"`)
  }
  if (config.legacyMigration !== undefined && config.legacyMigration !== 'eager' && config.legacyMigration !== 'conservative') {
    throw new Error('dsh-engram: legacyMigration must be one of eager|conservative')
  }
  if (config.ingest !== undefined && !INGEST_MODES.has(config.ingest)) {
    throw new Error(`dsh-engram: ingest must be one of off|light|eager, got "${String(config.ingest)}"`)
  }
  if (config.ingestIncludeSubagents !== undefined && typeof config.ingestIncludeSubagents !== 'boolean') {
    throw new Error('dsh-engram: ingestIncludeSubagents must be a boolean')
  }
  if (config.reflect !== undefined && !REFLECT_MODES.has(config.reflect)) {
    throw new Error(`dsh-engram: reflect must be one of off|suggest|auto, got "${String(config.reflect)}"`)
  }
  if (config.panelAccess !== undefined && config.panelAccess !== 'loopback' && config.panelAccess !== 'lan') {
    throw new Error(`dsh-engram: panelAccess must be one of loopback|lan, got "${String(config.panelAccess)}"`)
  }
  // 可信主机名（反代场景）：必须是字符串数组，且每项归一化后非空——写个空串或纯空白
  // 行等于「什么都没放行」，用户却以为配好了，所以 loud 失败比静默忽略好。
  if (config.trustedHosts !== undefined) {
    if (!Array.isArray(config.trustedHosts)) {
      throw new Error('dsh-engram: trustedHosts must be an array of host names')
    }
    for (const entry of config.trustedHosts) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        throw new Error(`dsh-engram: trustedHosts entries must be non-empty strings, got ${JSON.stringify(entry)}`)
      }
    }
  }
  // 工具白名单（#65）：三态语义——未写 = 全开（存量用户零影响）、空数组 = 全关、
  // 列表 = 只注册列出的。名字拼错必须 loud 失败：白名单少一个工具等于那个能力
  // 静默消失，而用户以为它还在。
  const toolsConfig = config.tools
  let tools: readonly string[] | undefined
  if (toolsConfig !== undefined) {
    const seen = new Set<string>()
    for (const name of toolsConfig) {
      if (!isEngramToolName(name)) {
        throw new Error(`dsh-engram: unknown tool "${name}" in tools (known: ${ENGRAM_TOOL_NAMES.join(', ')})`)
      }
      seen.add(name)
    }
    tools = [...seen]
  }
  // 闭馆整理子配置（#64）：启动轮默认延后 60s——挂载那一刻就跑整理，等于把本地推理
  // 摆在宿主的开机窗口里（报告人实测 DSH ready 之后主线程仍被占 10–25s）。
  // 0 = 立即（旧的阻塞行为，留给要立刻整理的部署）。
  const consolidationConfig = config.consolidation
  if (consolidationConfig !== undefined) {
    for (const key of Object.keys(consolidationConfig)) {
      if (!CONSOLIDATION_KEYS.has(key)) throw new Error(`dsh-engram: unknown consolidation key "${key}"`)
    }
    if (consolidationConfig.enabled !== undefined && typeof consolidationConfig.enabled !== 'boolean') {
      throw new Error('dsh-engram: consolidation.enabled must be a boolean')
    }
    if (consolidationConfig.startupDelayMs !== undefined
      && (!Number.isInteger(consolidationConfig.startupDelayMs) || consolidationConfig.startupDelayMs < 0 || consolidationConfig.startupDelayMs > 86_400_000)) {
      throw new Error('dsh-engram: consolidation.startupDelayMs must be an integer in [0, 86400000] (milliseconds)')
    }
  }
  const languageSetting = readLanguageSetting(config.language)
  if (languageSetting !== undefined && languageSetting !== 'auto' && !isLanguageCode(languageSetting)) {
    throw new Error(`dsh-engram: language must be "auto" or a language code (zh, en, ru, fr, …), got "${String(languageSetting)}"`)
  }
  if (config.profileTopN !== undefined && (!Number.isInteger(config.profileTopN) || config.profileTopN < 1 || config.profileTopN > 64)) {
    throw new Error('dsh-engram: profileTopN must be an integer in [1, 64]')
  }
  const hasProvider = config.provider !== undefined
  const hasModel = config.model !== undefined
  if (hasProvider !== hasModel) {
    throw new Error('dsh-engram: provider and model must be supplied together')
  }
  if (config.decayAfterDays !== undefined && (!Number.isInteger(config.decayAfterDays) || config.decayAfterDays < 1 || config.decayAfterDays > 3650)) {
    throw new Error('dsh-engram: decayAfterDays must be an integer in [1, 3650]')
  }
  if (config.decayImportanceBelow !== undefined && (config.decayImportanceBelow < 0 || config.decayImportanceBelow > 1)) {
    throw new Error('dsh-engram: decayImportanceBelow must be in [0, 1]')
  }
  if (config.injectTokenBudget !== undefined && (!Number.isInteger(config.injectTokenBudget) || config.injectTokenBudget < 128 || config.injectTokenBudget > 8192)) {
    throw new Error('dsh-engram: injectTokenBudget must be an integer in [128, 8192]')
  }
  if (config.injectItemBudgetStart !== undefined
    && (!Number.isInteger(config.injectItemBudgetStart) || config.injectItemBudgetStart < 40 || config.injectItemBudgetStart > 2000)) {
    throw new Error('dsh-engram: injectItemBudgetStart must be an integer in [40, 2000]')
  }
  if (config.injectItemBudgetDecay !== undefined && (config.injectItemBudgetDecay < 0.5 || config.injectItemBudgetDecay > 1)) {
    throw new Error('dsh-engram: injectItemBudgetDecay must be in [0.5, 1]')
  }
  if (config.injectItemBudgetFloor !== undefined
    && (!Number.isInteger(config.injectItemBudgetFloor) || config.injectItemBudgetFloor < 8 || config.injectItemBudgetFloor > 200)) {
    throw new Error('dsh-engram: injectItemBudgetFloor must be an integer in [8, 200]')
  }
  if (config.injectItemBudgetStart !== undefined && config.injectItemBudgetFloor !== undefined
    && config.injectItemBudgetFloor > config.injectItemBudgetStart) {
    throw new Error('dsh-engram: injectItemBudgetFloor must not exceed injectItemBudgetStart')
  }
  if (config.assessReminder !== undefined && typeof config.assessReminder !== 'boolean') {
    throw new Error('dsh-engram: assessReminder must be a boolean')
  }
  if (config.palaceChangeWindowSec !== undefined
    && (!Number.isInteger(config.palaceChangeWindowSec) || config.palaceChangeWindowSec < 5 || config.palaceChangeWindowSec > 600)) {
    throw new Error('dsh-engram: palaceChangeWindowSec must be an integer in [5, 600] (seconds)')
  }
  if (config.rankRecencyWeight !== undefined && (config.rankRecencyWeight < 0 || config.rankRecencyWeight > 2)) {
    throw new Error('dsh-engram: rankRecencyWeight must be in [0, 2]')
  }
  if (config.rankProofWeight !== undefined && (config.rankProofWeight < 0 || config.rankProofWeight > 2)) {
    throw new Error('dsh-engram: rankProofWeight must be in [0, 2]')
  }
  if (config.historyBackfillDays !== undefined && (!Number.isInteger(config.historyBackfillDays) || config.historyBackfillDays < 0 || config.historyBackfillDays > 3650)) {
    throw new Error('dsh-engram: historyBackfillDays must be an integer in [0, 3650] (0 = unlimited)')
  }
  if (config.historyBackfillMaxTurnsPerSession !== undefined
    && (!Number.isInteger(config.historyBackfillMaxTurnsPerSession) || config.historyBackfillMaxTurnsPerSession < 1 || config.historyBackfillMaxTurnsPerSession > 500)) {
    throw new Error('dsh-engram: historyBackfillMaxTurnsPerSession must be an integer in [1, 500]')
  }
  if (config.historyBackfillMaxTotalTurns !== undefined
    && (!Number.isInteger(config.historyBackfillMaxTotalTurns) || config.historyBackfillMaxTotalTurns < 1 || config.historyBackfillMaxTotalTurns > 5000)) {
    throw new Error('dsh-engram: historyBackfillMaxTotalTurns must be an integer in [1, 5000]')
  }
  const jev = config.jev
  if (jev !== undefined) {
    // Поля прежнего формата (apiKey/baseUrl) не читаются с переезда ключа к провайдеру
    // хоста; одноразовое предупреждение объясняет это тому, у кого они уже написаны.
    const legacy = legacyJevFields(jev)
    if (legacy.length > 0) noteLegacyJevFields('cordis.yml', legacy)
    if (jev.enabled !== undefined && typeof jev.enabled !== 'boolean') {
      throw new Error('dsh-engram: jev.enabled must be a boolean')
    }
    if (jev.provider !== undefined && (typeof jev.provider !== 'string' || jev.provider.trim() === '')) {
      throw new Error('dsh-engram: jev.provider must be a non-empty string')
    }
    if (jev.model !== undefined && (typeof jev.model !== 'string' || jev.model.trim() === '')) {
      throw new Error('dsh-engram: jev.model must be a non-empty string')
    }
    if (jev.endpoint !== undefined) {
      let scheme = ''
      try {
        scheme = new URL(jev.endpoint).protocol
      } catch {
        throw new Error('dsh-engram: jev.endpoint must be an http(s) URL')
      }
      if (scheme !== 'https:' && scheme !== 'http:') {
        throw new Error('dsh-engram: jev.endpoint must be an http(s) URL')
      }
    }
    if (jev.protocol !== undefined && jev.protocol !== 'systemone' && jev.protocol !== 'chat') {
      throw new Error('dsh-engram: jev.protocol must be one of systemone|chat')
    }
    if (jev.timeoutMs !== undefined && (!Number.isInteger(jev.timeoutMs) || jev.timeoutMs < 1000 || jev.timeoutMs > 60000)) {
      throw new Error('dsh-engram: jev.timeoutMs must be an integer in [1000, 60000]')
    }
    if (jev.deferMergeAbove !== undefined && (jev.deferMergeAbove < 0.5 || jev.deferMergeAbove > 1)) {
      throw new Error('dsh-engram: jev.deferMergeAbove must be in [0.5, 1]')
    }
    if (jev.deferAcceptBelow !== undefined && (jev.deferAcceptBelow < 0 || jev.deferAcceptBelow > 0.5)) {
      throw new Error('dsh-engram: jev.deferAcceptBelow must be in [0, 0.5]')
    }
    if (jev.contradictMinProbability !== undefined && (jev.contradictMinProbability < 0.5 || jev.contradictMinProbability > 1)) {
      throw new Error('dsh-engram: jev.contradictMinProbability must be in [0.5, 1]')
    }
    if ((jev.deferAcceptBelow ?? 0.15) >= (jev.deferMergeAbove ?? 0.85)) {
      throw new Error('dsh-engram: jev.deferAcceptBelow must be less than jev.deferMergeAbove')
    }
  }
  const embedderConfig = config.embedder
  const embedderKind = embedderConfig?.kind ?? 'local'
  if (embedderConfig !== undefined) {
    for (const key of Object.keys(embedderConfig)) {
      if (!EMBEDDER_KEYS.has(key)) throw new Error(`dsh-engram: unknown embedder key "${key}"`)
    }
    if (embedderConfig.kind !== undefined && embedderConfig.kind !== 'local' && embedderConfig.kind !== 'remote') {
      throw new Error('dsh-engram: embedder.kind must be one of local|remote')
    }
    if (embedderConfig.localPooling !== undefined && embedderConfig.localPooling !== 'mean' && embedderConfig.localPooling !== 'cls') {
      throw new Error('dsh-engram: embedder.localPooling must be one of mean|cls')
    }
    if (embedderConfig.batchSize !== undefined
      && (!Number.isInteger(embedderConfig.batchSize) || embedderConfig.batchSize < 1 || embedderConfig.batchSize > 256)) {
      throw new Error('dsh-engram: embedder.batchSize must be an integer in [1, 256]')
    }
    if (embedderConfig.timeoutMs !== undefined
      && (!Number.isInteger(embedderConfig.timeoutMs) || embedderConfig.timeoutMs < 1000 || embedderConfig.timeoutMs > 600000)) {
      throw new Error('dsh-engram: embedder.timeoutMs must be an integer in [1000, 600000]')
    }
    const baseUrl = embedderConfig.baseUrl
    if (baseUrl !== undefined && baseUrl !== '') {
      try {
        const parsed = new URL(baseUrl)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('unsupported protocol')
      } catch {
        throw new Error('dsh-engram: embedder.baseUrl must be an http(s) URL')
      }
    }
    // 只对选中的后端提要求：local 不必知道 baseUrl，remote 不必知道模型缓存。
    if (embedderKind === 'remote') {
      if (embedderConfig.model === undefined || embedderConfig.model === '') {
        throw new Error('dsh-engram: embedder.kind=remote requires embedder.model')
      }
      if (baseUrl === undefined || baseUrl === '') {
        throw new Error('dsh-engram: embedder.kind=remote requires embedder.baseUrl')
      }
    }
  }
  // 数据目录跟着宿主的数据根走：`$DSH_HOME` 是宿主的单一事实源（见 @deepseek-ai/dsh-home-paths
  // 的 resolveDshHome：显式值 > `$DSH_HOME` > `~/.dsh`）。此前这里写死 `~/.dsh/engram`，
  // 迁移 home 的机器会把库留在旧盘上，且完全静默（#51）。
  const dshHome = resolveDshHome()
  const legacyDbDir = join(homedir(), '.dsh', 'engram')
  const dbDir = config.dbDir ?? join(dshHome, 'engram')
  return {
    dbDir,
    dshHome,
    dbDirExplicit: config.dbDir !== undefined,
    legacyDbDir,
    legacyMigration: config.legacyMigration ?? 'eager',
    injectProfile: config.injectProfile ?? true,
    profileTopN: config.profileTopN ?? 8,
    modelCacheDir: config.modelCacheDir ?? join(dbDir, 'models'),
    hfEndpoint: config.hfEndpoint,
    ingest: config.ingest ?? 'off',
    ingestIncludeSubagents: config.ingestIncludeSubagents ?? false,
    reflect: config.reflect ?? 'off',
    language: resolveLanguage(languageSetting ?? 'auto'),
    languageSetting,
    redactWords: config.redactWords ?? [],
    tools,
    routeOverride: hasProvider && hasModel ? { provider: config.provider!, model: config.model! } : undefined,
    decayAfterDays: config.decayAfterDays ?? 30,
    decayImportanceBelow: config.decayImportanceBelow ?? 0.3,
    injectTokenBudget: config.injectTokenBudget ?? 1024,
    injectItemBudgetStart: config.injectItemBudgetStart ?? 160,
    injectItemBudgetDecay: config.injectItemBudgetDecay ?? 0.9,
    injectItemBudgetFloor: config.injectItemBudgetFloor ?? 24,
    assessReminder: config.assessReminder ?? true,
    reflectReminder: config.reflectReminder ?? true,
    rankRecencyWeight: config.rankRecencyWeight ?? 0.2,
    rankProofWeight: config.rankProofWeight ?? 0.1,
    queryRewrite: config.queryRewrite ?? true,
    autoSlot: config.autoSlot ?? true,
    reviewScheduling: config.reviewScheduling ?? true,
    panelAccess: config.panelAccess ?? 'loopback',
    trustedHosts: normalizeTrustedHosts(config.trustedHosts),
    consolidation: {
      enabled: consolidationConfig?.enabled ?? true,
      startupDelayMs: consolidationConfig?.startupDelayMs ?? 60_000,
    },
    palaceChangeWindowSec: config.palaceChangeWindowSec ?? 30,
    historyBackfill: {
      days: config.historyBackfillDays ?? 7,
      maxTurnsPerSession: config.historyBackfillMaxTurnsPerSession ?? 20,
      maxTotalTurns: config.historyBackfillMaxTotalTurns ?? 200,
      includeSubagents: config.historyBackfillIncludeSubagents ?? false,
      includeSeeded: config.historyBackfillIncludeSeeded ?? false,
      includeNoCwd: config.historyBackfillIncludeNoCwd ?? false,
    },
    jev: {
      enabled: config.jev?.enabled ?? false,
      provider: config.jev?.provider,
      model: config.jev?.model,
      endpoint: config.jev?.endpoint,
      protocol: config.jev?.protocol ?? 'systemone',
      timeoutMs: config.jev?.timeoutMs ?? 3000,
      deferMergeAbove: config.jev?.deferMergeAbove ?? 0.85,
      deferAcceptBelow: config.jev?.deferAcceptBelow ?? 0.15,
      contradictMinProbability: config.jev?.contradictMinProbability ?? 0.8,
    },
    embedder: {
      kind: embedderKind,
      localModel: embedderConfig?.localModel,
      localPooling: embedderConfig?.localPooling,
      remote: embedderKind === 'remote' && embedderConfig?.model !== undefined && embedderConfig.baseUrl !== undefined
        ? {
            model: embedderConfig.model,
            baseUrl: embedderConfig.baseUrl,
            apiKey: embedderConfig.apiKey,
            apiKeyEnv: embedderConfig.apiKeyEnv,
            batchSize: embedderConfig.batchSize ?? 32,
            timeoutMs: embedderConfig.timeoutMs ?? 30000,
          }
        : undefined,
    },
  }
}
