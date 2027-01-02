/**
 * Настройки Jev, задаваемые из панели: сохраняются в `<dbDir>/jev-config.json` (0600)
 * и пофайлово перекрывают подконфигурацию `jev` из cordis.yml.
 *
 * Здесь хранится только то, что действительно относится к Jev: включён ли он,
 * какой провайдер DSH и какая его модель выбраны, тайм-аут. Ни адреса, ни токена
 * тут нет и быть не должно — их берёт у хоста мост `./host.ts` в момент вызова,
 * поэтому провайдеры и ключи вводятся ровно в одном месте, у хоста.
 *
 * Сборка судьи не кэшируется: конструктор — это замыкание без состояния, а файл
 * настроек читается мелко, поэтому каждая точка сборки разрешает его заново и
 * сохранение в панели действует сразу. Битый файл настроек считается пустым
 * перекрытием: запуск не блокируется, панель перезапишет файл при сохранении.
 * @module @kenz1117/dsh-engram/jev/runtime
 */

import { readFileSync, writeFileSync } from 'node:fs'
import type { JevProtocol, ResolvedJevConfig } from '../config.ts'
import type { JudgeProvider } from '../write-disposition.ts'
import { message } from '../i18n/messages.ts'
import { createMemoryJudge } from './client.ts'
import { resolveJevConnection, type HostContext } from './host.ts'
import { legacyJevFields, noteLegacyJevFields } from './stale.ts'
import type { LlmRoute } from '../llm/client.ts'

/** Поля Jev, которые правит панель; три порога остаются расширенной настройкой cordis.yml. */
export interface JevOverride {
  /** Включён ли вердикт Jev. */
  readonly enabled?: boolean
  /** Провайдер DSH (ключ в `providers` плагина `llm-pi-ai`). */
  readonly provider?: string
  /** Модель провайдера (id из его списка моделей). */
  readonly model?: string
  /** Полный адрес эндпоинта; пусто = вывести шаблоном из baseURL провайдера по протоколу. */
  readonly endpoint?: string
  /** Протокол судьи: systemone (приватный Noul) либо chat (OpenAI-совместимый). */
  readonly protocol?: JevProtocol
  /** Тайм-аут одного запроса в миллисекундах (целое, 1000-60000). */
  readonly timeoutMs?: number
}

/** Вид настроек Jev для панели: ни ключа, ни адреса — только выбор и пороги. */
export interface JevConfigView {
  readonly enabled: boolean
  readonly provider: string | undefined
  readonly model: string | undefined
  /** Адрес эндпоинта из настроек; undefined = подставить шаблон от провайдера. */
  readonly endpoint: string | undefined
  readonly protocol: JevProtocol
  readonly timeoutMs: number
  readonly deferMergeAbove: number
  readonly deferAcceptBelow: number
  readonly contradictMinProbability: number
}

/** Путь к файлу перекрытия (каталог уже 0700, сам файл — 0600, двойная защита). */
export function jevOverridePath(dbDir: string): string {
  return `${dbDir}/jev-config.json`
}

/** Прочитать перекрытие: нет файла, битый JSON или мусор — всё считается пустым перекрытием. */
export function loadJevOverride(dbDir: string): JevOverride {
  let raw: string
  try {
    raw = readFileSync(jevOverridePath(dbDir), 'utf8')
  } catch {
    // Файла нет (панель ещё не сохраняла): пустое перекрытие, работает cordis.yml.
    return {}
  }
  try {
    return collectOverride(JSON.parse(raw) as unknown)
  } catch {
    // Испорченный руками JSON: запуск не блокируем, панель перезапишет файл целиком.
    return {}
  }
}

/**
 * Свести произвольный JSON к перекрытию: известные поля по одному, остальное
 * отбрасывается. Поля прежнего формата (`apiKey`, `baseUrl`) намеренно не читаются:
 * ключ и адрес больше не хранятся у Jev, их место занял выбор провайдера у хоста.
 */
function collectOverride(value: unknown): JevOverride {
  if (value === null || typeof value !== 'object') return {}
  const raw = value as Record<string, unknown>
  // Прежний формат не читаем, но и не прячем: одноразовое предупреждение скажет,
  // что ключ из этого файла больше не используется и куда он переехал.
  const legacy = legacyJevFields(raw)
  if (legacy.length > 0) noteLegacyJevFields('jev-config.json', legacy)
  return {
    ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
    ...(typeof raw.provider === 'string' && raw.provider !== '' ? { provider: raw.provider } : {}),
    ...(typeof raw.model === 'string' && raw.model !== '' ? { model: raw.model } : {}),
    ...(typeof raw.endpoint === 'string' && raw.endpoint !== '' ? { endpoint: raw.endpoint } : {}),
    // Файл старой версии ключа protocol не знает: отсутствие = следовать cordis.yml.
    ...(raw.protocol === 'systemone' || raw.protocol === 'chat' ? { protocol: raw.protocol } : {}),
    ...(typeof raw.timeoutMs === 'number' && Number.isInteger(raw.timeoutMs)
      ? { timeoutMs: raw.timeoutMs }
      : {}),
  }
}

/** Записать перекрытие целиком (вызывающий уже проверил его через `parseJevPatch`). */
export function saveJevOverride(dbDir: string, override: JevOverride): void {
  writeFileSync(jevOverridePath(dbDir), `${JSON.stringify(override, null, 2)}\n`, { mode: 0o600 })
}

/**
 * Разобрать правку из панели: известные поля проверяются по одному, при любой
 * негодности отвергается вся правка. `provider: ''` очищает выбор провайдера
 * (Jev при этом молча уходит в чистые правила); отсутствующее поле сохраняет текущее.
 * @param current - текущее перекрытие (основа слияния).
 * @param patch - сырой объект из тела POST.
 * @returns при годности — слитое перекрытие целиком; иначе текст ошибки с префиксом `invalid:`.
 */
export function parseJevPatch(current: JevOverride, patch: Readonly<Record<string, unknown>>, base?: ResolvedJevConfig): JevOverride | string {
  const merged: {
    enabled?: boolean
    provider?: string
    model?: string
    endpoint?: string
    protocol?: JevProtocol
    timeoutMs?: number
  } = { ...current }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') return message('misc.jevEnabledMustBeBoolean')
    merged.enabled = patch.enabled
  }
  if (patch.provider !== undefined) {
    if (typeof patch.provider !== 'string') return message('misc.jevProviderMustBeString')
    // Пустая строка = снять выбор провайдера; непустая — без крайних пробелов.
    const trimmed = patch.provider.trim()
    if (trimmed === '') delete merged.provider
    else merged.provider = trimmed
  }
  if (patch.model !== undefined) {
    if (typeof patch.model !== 'string') return message('misc.jevModelMustNotBeEmpty')
    const trimmed = patch.model.trim()
    if (trimmed === '') delete merged.model
    else merged.model = trimmed
  }
  if (patch.endpoint !== undefined) {
    if (typeof patch.endpoint !== 'string') return message('misc.jevEndpointMustBeHttp')
    const trimmed = patch.endpoint.trim()
    // Пустая строка = вернуться к шаблону от провайдера.
    if (trimmed === '') {
      delete merged.endpoint
    } else {
      let scheme = ''
      try {
        scheme = new URL(trimmed).protocol
      } catch {
        scheme = ''
      }
      if (scheme !== 'http:' && scheme !== 'https:') return message('misc.jevEndpointMustBeHttp')
      merged.endpoint = trimmed
    }
  }
  if (patch.protocol !== undefined) {
    if (typeof patch.protocol !== 'string') return message('misc.jevProtocolMustBeKnown')
    // Пустая строка = снять выбор протокола (следовать cordis.yml); другое имя —
    // отказ всей правки целиком, как у прочих негодных полей.
    const trimmed = patch.protocol.trim()
    if (trimmed === '') delete merged.protocol
    else if (trimmed !== 'systemone' && trimmed !== 'chat') return message('misc.jevProtocolMustBeKnown')
    else merged.protocol = trimmed
  }
  // 先比较“清空后的有效配置”：空串只是取消覆盖项，未必改变有效 provider/protocol。
  const effectiveOf = (override: JevOverride) => base === undefined
    ? { provider: named(override.provider), model: named(override.model), protocol: override.protocol ?? 'systemone' }
    : effectiveJevConfig(base, override)
  const currentEffective = effectiveOf(current)
  const candidateEffective = effectiveOf(merged)
  const providerChanged = candidateEffective.provider !== currentEffective.provider
  const protocolChanged = candidateEffective.protocol !== currentEffective.protocol
  const modelExplicitlyChanged = patch.model !== undefined && typeof patch.model === 'string' && patch.model.trim() !== (currentEffective.model ?? '')
  if ((providerChanged || protocolChanged) && !modelExplicitlyChanged) delete merged.model
  if (patch.timeoutMs !== undefined) {
    const value = patch.timeoutMs
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1000 || value > 60000) {
      return message('misc.jevTimeoutMsMustBeInteger')
    }
    merged.timeoutMs = value
  }
  return merged
}

/** jev-test：provider/protocol 真正变化且没有给出新 model 时，留空交给连接器安全选择。 */
export function selectJevTestModel(
  base: ResolvedJevConfig,
  body: Readonly<Record<string, unknown>>,
  provider: string | undefined,
  protocol: JevProtocol,
  providerFallback = false,
): string | undefined {
  const providerChanged = !providerFallback && provider !== base.provider
  const protocolChanged = protocol !== base.protocol
  const modelInput = typeof body.model === 'string' ? body.model.trim() : ''
  const modelChanged = modelInput !== '' && modelInput !== (base.model ?? '')
  if ((providerChanged || protocolChanged) && !modelChanged) return ''
  return modelInput !== '' ? modelInput : base.model
}

/** jev-test：显式空 endpoint 表示按 provider/protocol 推导模板，缺省才沿用已保存 endpoint。 */
export function selectJevTestEndpoint(
  base: ResolvedJevConfig,
  body: Readonly<Record<string, unknown>>,
): string | undefined {
  if (typeof body.endpoint === 'string') {
    const value = body.endpoint.trim()
    return value === '' ? undefined : value
  }
  return base.endpoint
}

/** jev-test 是否可继承会话 model：YAML 与有效 protocol 都未变，且 provider 未被显式切换。 */
export function canInheritJevTestSessionModel(
  base: ResolvedJevConfig,
  yamlBase: ResolvedJevConfig,
  provider: string | undefined,
  protocol: JevProtocol,
  sessionProvider: string | undefined,
  modelInput: string,
): boolean {
  return modelInput === ''
    && protocol === yamlBase.protocol
    && protocol === base.protocol
    && (base.provider === undefined || provider === base.provider)
    && sessionProvider === provider
    && (base.model === undefined || base.model === '')
}

/**
 * Непустое значение либо `undefined`: пустая строка означает «поле не названо»,
 * а не «названо пустым». Без этого шага очищенное поле панели затирало бы значение
 * из cordis.yml вместо того, чтобы уступить ему место.
 */
function named(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined
}

/**
 * Слить перекрытие панели с базой из cordis.yml по полям.
 *
 * Провайдер и модель вправе остаться неназванными: провайдера тогда подставит ленивый
 * резолвер соединения (маршрут текущей сессии), а модель — первая Jev-модель этого
 * провайдера. Поэтому `enabled` здесь означает только «пользователь включил Jev»:
 * снимать его заранее значило бы терять наследование, которое видно лишь в момент вопроса.
 */
export function effectiveJevConfig(base: ResolvedJevConfig, override: JevOverride): ResolvedJevConfig {
  const overrideProvider = named(override.provider)
  const baseProvider = named(base.provider)
  const provider = overrideProvider ?? baseProvider
  const protocol = override.protocol ?? base.protocol
  const providerChanged = overrideProvider !== undefined && overrideProvider !== baseProvider
  const protocolChanged = override.protocol !== undefined && override.protocol !== base.protocol
  // База model принадлежит base provider/protocol: при их смене нельзя наследовать её.
  const model = named(override.model) ?? ((providerChanged || protocolChanged) ? undefined : named(base.model))
  return {
    enabled: override.enabled ?? base.enabled,
    provider,
    model,
    // Адрес хранится отдельно: пусто означает «подставить шаблон от провайдера».
    endpoint: override.endpoint ?? base.endpoint,
    // Протокол правит панелью; у базы из yml он уже разрешён (по умолчанию systemone),
    // поэтому перекрытие без ключа protocol просто наследует его.
    protocol,
    timeoutMs: override.timeoutMs ?? base.timeoutMs,
    deferMergeAbove: base.deferMergeAbove,
    deferAcceptBelow: base.deferAcceptBelow,
    contradictMinProbability: base.contradictMinProbability,
  }
}

/** Собрать вид для панели по действующей конфигурации. */
export function jevConfigView(base: ResolvedJevConfig, override: JevOverride): JevConfigView {
  const config = effectiveJevConfig(base, override)
  return {
    enabled: config.enabled,
    provider: config.provider,
    model: config.model,
    endpoint: config.endpoint,
    protocol: config.protocol,
    timeoutMs: config.timeoutMs,
    deferMergeAbove: config.deferMergeAbove,
    deferAcceptBelow: config.deferAcceptBelow,
    contradictMinProbability: config.contradictMinProbability,
  }
}

/**
 * Единая точка сборки: отдать поставщика судьи Jev — функцию, которая собирает судью
 * в момент операции. Результат раскладывается в зависимости четырёх видов
 * (запись, инструменты, последний ход, догрузка истории).
 *
 * Поставщик читает перекрытие панели и базу cordis.yml при каждом вызове, а реквизиты
 * соединения резолвятся ещё позже — при первом вопросе судьи, где и доопределяются
 * провайдер и модель, которых не назвал никто. Поэтому включение Jev и смена провайдера,
 * модели или адреса в панели действуют без перезапуска, а не только при загрузке плагина.
 * Три порога задаются лишь в cordis.yml и меняются с перезапуском.
 * @param ctx - контекст плагина (доступ к сервисам хоста: llm, settings, credentials).
 * @param base - база из cordis.yml.
 * @param dbDir - каталог данных (там лежит файл перекрытия).
 * @param route - текущий маршрут сессии { provider, model }或旧的 provider-only callback。
 *   仅在面板和 cordis.yml 都未显式指定时继承；在真正提问时读取，因此会话中途换路由也能跟随。
 */
export function resolveJevField(
  ctx: HostContext,
  base: ResolvedJevConfig,
  dbDir: string,
  route?: () => LlmRoute | string | undefined,
): { resolveJudge: JudgeProvider } {
  return {
    resolveJudge: () => {
      const config = effectiveJevConfig(base, loadJevOverride(dbDir))
      if (!config.enabled) return undefined
      const configured = config.provider
      const configuredModel = (config.model ?? '').trim()
      const endpoint = config.endpoint
      const protocol = config.protocol
      const timeoutMs = config.timeoutMs
      return createMemoryJudge(config, () => {
        const routed = route?.()
        const routedProvider = typeof routed === 'string' ? routed : routed?.provider ?? ''
        const routedModel = typeof routed === 'object' && routed !== null ? (routed.model ?? '').trim() : ''
        // 面板/YAML 显式选择优先；仅未指定 provider 或显式 provider 与会话 provider 相同时，
        // 才可继承会话 model，避免把另一个 provider 的模型混入请求。
        const provider = configured !== undefined && configured !== '' ? configured : routedProvider
        const canInheritSessionModel = (configured === undefined || configured === '') || routedProvider === provider
        let inheritedModel = ''
        let validateInheritedModel = false
        if (configuredModel === '' && canInheritSessionModel && protocol === base.protocol && routedModel !== '' && provider !== '') {
          inheritedModel = routedModel
          validateInheritedModel = protocol === 'systemone'
        }
        const model = configuredModel !== '' ? configuredModel : inheritedModel
        return resolveJevConnection(ctx, provider, model, timeoutMs, endpoint, protocol, validateInheritedModel)
      })
    },
  }
}
