/**
 * Мост к хосту DSH: провайдеры, их модели и ключи живут в одном месте — у хоста.
 *
 * Jev не хранит ни токен, ни адрес. Панель выбирает провайдера из числа
 * **настроенных** в DSH (`ctx.llm.listConfigurableProviders()`, отбор по признаку
 * `declared`), а реквизиты собираются в момент вызова:
 *   адрес  — шаблон от `baseURL` провайдера по выбранному протоколу (можно
 *            переопределить в настройках Jev);
 *   ключ   — из хранилища секретов по ссылке `apiKeyEnv` (`ctx.credentials.resolve`).
 *
 * Шаблон адреса зависит от протокола: `systemone` → `{baseURL}/systemone`
 * (проверено на живом провайдере: при `baseURL = https://api.aitunnel.ru/v1`
 * эндпоинт `…/v1/systemone` отвечает корректным Noul-ответом), `chat` →
 * `{baseURL}/chat/completions` (любой OpenAI-совместимый эндпоинт, см. ./client.ts).
 * Переопределённый адрес в обоих случаях проходит одну и ту же проверку
 * происхождения (`isTrustedJevEndpoint`): ключ хоста уезжает только тому же origin.
 *
 * 目录之外有一个特例（#79）：DSH 插件 `dsh-opencode-go` 是独立的 LLM 适配器，只注册
 * 路由 `dsh-opencode-go`，不进 configurable-provider 目录，上面的循环看不到它；但它的
 * 设置仍是宿主的一个配置条目——`settings.describe()` 按条目 id（`opencode-go`）交出
 * accounts / apiKeyEnv / baseURL，密钥照旧经 `ctx.credentials` 解析。Go 的决策模型在
 * 网关的另一个根上（聊天根 `…/go/v1`，决策根 `…/go/systemone/v1`），System One 端点
 * 单独推导（`openCodeGoSystemOneEndpoint`）。
 *
 * Почему не через `ctx.llm.stream`: у Jev собственный контракт ответа (вероятности
 * по вопросам) и ленивая сборка реквизитов, поэтому HTTP-клиент остаётся свой,
 * а у хоста берутся только реквизиты — тогда токен вводится ровно в одном месте.
 *
 * @module @kenz1117/dsh-engram/jev/host
 */

import type { JevProtocol } from '../config.ts'
import { message } from '../i18n/messages.ts'

/** Минимальный вид сервиса `llm` хоста; лишние поля не читаем. */
interface HostLlm {
  listConfigurableProviders?: () => readonly HostConfigurableProvider[]
  listProviders?: () => readonly HostProvider[]
}

interface HostConfigurableProvider {
  readonly provider?: unknown
  readonly displayName?: unknown
  readonly settingsNs?: unknown
  readonly settingsPath?: unknown
  /** true = провайдер объявлен в настройках; false = взят из встроенного каталога. */
  readonly declared?: unknown
}

interface HostProvider {
  readonly id?: unknown
  readonly name?: unknown
}

/**
 * 路由名：DSH 插件 `dsh-opencode-go` 给宿主 `llm` 注册适配器时用的 provider id。
 * 会话跑在 OpenCode Go 上时，路由回落交来的提供商（`sessionState.route.provider`）就是它。
 */
export const OPENCODE_GO_ROUTE = 'dsh-opencode-go'

/**
 * 上述插件在配置文件里的条目 id（其 cordis.patch.yml：`id: opencode-go`），即
 * `settings.describe()` 里的 ns。id 由插件自己的 bundle patch 写死；手工改过 id 的
 * 配置不在识别范围内。
 */
const OPENCODE_GO_ENTRY = 'opencode-go'

/** OpenCode Go 插件在目录里的显示名（下拉里显示为「OpenCode Go (dsh-opencode-go)」）。 */
const OPENCODE_GO_DISPLAY_NAME = 'OpenCode Go'

/** Минимальный вид сервиса `settings` хоста. */
interface HostSettings {
  describe?: (options?: unknown) => Promise<readonly HostDescriptor[]>
}

interface HostDescriptor {
  readonly ns?: unknown
  readonly value?: unknown
}

/** Минимальный вид сервиса `credentials` хоста. */
interface HostCredentials {
  resolve?: (ref: string) => Promise<{ readonly value?: unknown } | undefined>
}

/** Вид контекста плагина: нужен только доступ к сервисам хоста по имени. */
export interface HostContext {
  get: (name: string) => unknown
}

/** Провайдер для панели: идентификатор, подпись, шаблоны адресов и модели из настроек. */
export interface JevProviderEntry {
  readonly id: string
  readonly displayName: string
  /** Корень API провайдера из настроек DSH; undefined = в настройках его нет. */
  readonly baseUrl: string | undefined
  /** Шаблон адреса System One, который панель подставляет в поле; undefined = не вывести. */
  readonly endpoint: string | undefined
  /** chat 协议的端点模板（{baseURL}/chat/completions）；undefined = 不输出。 */
  readonly chatEndpoint: string | undefined
  /** Модели из настроек провайдера (без обращения к сети); может быть пустым. */
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

/** Каталог, который панель показывает в выпадающих списках. */
export interface JevCatalog {
  readonly providers: readonly JevProviderEntry[]
}

/** Собранное соединение: всё, что нужно HTTP-клиенту Jev для одного запроса. */
export interface JevConnection {
  /** Полный адрес эндпоинта (из настроек Jev либо шаблоном от провайдера по протоколу). */
  readonly endpoint: string
  readonly apiKey: string
  readonly model: string
  readonly timeoutMs: number
  /** 请求协议：systemone（私有 System One）或 chat（OpenAI 兼容 chat completions）。 */
  readonly protocol: JevProtocol
}

/** Живой список моделей провайдера (ответ `GET {baseURL}/models`). */
export interface JevModelList {
  readonly models: readonly string[]
  /** true = в списке нашлись Jev-модели и список сужен до них. */
  readonly filtered: boolean
  readonly error: string | undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function readBoolean(record: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = record?.[key]
  return typeof value === 'boolean' ? value : undefined
}

/** Пройти по пути вида `['providers', 'aitunnel']` внутри конфигурации плагина хоста. */
function readPath(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    const record = asRecord(current)
    if (record === undefined) return undefined
    current = record[segment]
  }
  return current
}

/** Модели из конфигурации провайдера: `[{id, name}]`; битые записи пропускаем. */
function readModels(profile: Record<string, unknown> | undefined): { id: string; name: string }[] {
  const models = profile?.models
  if (!Array.isArray(models)) return []
  const result: { id: string; name: string }[] = []
  for (const entry of models) {
    const record = asRecord(entry)
    const id = readString(record, 'id')
    if (id === undefined) continue
    result.push({ id, name: readString(record, 'name') ?? id })
  }
  return result
}

/** Собрать адрес из корня и относительного пути, не теряя уже имеющийся `/`. */
function joinUrl(base: string, relative: string): string | undefined {
  try {
    return new URL(relative, base.endsWith('/') ? base : `${base}/`).toString()
  } catch {
    return undefined
  }
}

/**
 * Шаблон адреса System One от корня API провайдера.
 * `https://api.aitunnel.ru/v1` → `https://api.aitunnel.ru/v1/systemone`
 * (системный путь — сосед `/chat/completions` в том же корне API).
 */
export function systemOneEndpoint(baseUrl: string): string | undefined {
  return joinUrl(baseUrl, 'systemone')
}

/**
 * OpenCode Go 网关的 System One 端点（#79）。
 *
 * Go 的决策模型（目录里 `type: "decision"`，如 `jev-1.14` / `gemini-decision-1`）不在
 * 聊天根上：网关 `/models` 目录给每台决策模型写的 `api.systemone.base_url` 是
 * `…/go/systemone/v1`，与聊天根 `…/go/v1` 并列。规则 = 把结尾的 `/v1` 换成
 * `/systemone/v1`，再拼协议路径；根已经是决策根（`…/systemone/v1`）时只拼协议路径。
 * 结尾不是 `/v1` 的根不猜：返回 undefined，调用方退回通用模板 `{base}/systemone`
 * （面板的地址字段可覆写，自定义网关的用户自行填）。
 */
export function openCodeGoSystemOneEndpoint(baseUrl: string): string | undefined {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  const path = url.pathname.replace(/\/+$/, '')
  if (!path.endsWith('/systemone/v1')) {
    if (!path.endsWith('/v1')) return undefined
    url.pathname = `${path.slice(0, -'/v1'.length)}/systemone/v1`
  }
  url.search = ''
  url.hash = ''
  return joinUrl(url.toString(), 'systemone')
}

/**
 * chat 协议的端点模板：由提供商 API 根推导（#59 chat 通道）。
 * `https://api.aitunnel.ru/v1` → `https://api.aitunnel.ru/v1/chat/completions`
 * （OpenAI 兼容服务器的标准路径，与 `/systemone` 同根相邻）。
 */
export function chatCompletionsEndpoint(baseUrl: string): string | undefined {
  return joinUrl(baseUrl, 'chat/completions')
}

/**
 * 宿主凭据只能发往 provider 配置中已信任的 origin。面板可以覆盖同源路径，
 * 但不能把存储在 DSH 凭据库里的 Bearer key 指向另一个服务。
 */
export function isTrustedJevEndpoint(baseUrl: string, endpoint: string): boolean {
  try {
    const trusted = new URL(baseUrl)
    const candidate = new URL(endpoint)
    return (candidate.protocol === 'http:' || candidate.protocol === 'https:')
      && candidate.username === ''
      && candidate.password === ''
      && candidate.origin === trusted.origin
  } catch {
    return false
  }
}

/**
 * Все активные записи профиля: по одной на каждый загруженный плагин с волатильными
 * полями Config (ns = id записи). Сбой сервиса хоста читается как «нет записей»:
 * каталог тогда просто не пополняется, а панель не разваливается.
 */
async function readSettingsDescriptors(ctx: HostContext): Promise<readonly HostDescriptor[]> {
  const settings = ctx.get('settings') as HostSettings | undefined
  if (settings?.describe === undefined) return []
  try {
    const descriptors: unknown = await settings.describe()
    return Array.isArray(descriptors) ? descriptors as readonly HostDescriptor[] : []
  } catch {
    return []
  }
}

/** Дескриптор конфигурации хоста по namespace (например `llm-pi-ai`). */
async function readSettingsValue(ctx: HostContext, ns: string): Promise<unknown> {
  for (const descriptor of await readSettingsDescriptors(ctx)) {
    if (descriptor.ns === ns) return descriptor.value
  }
  return undefined
}

/** Конфигурация провайдера: подпись, `baseURL`, ссылка на ключ и модели. */
async function readProviderProfile(
  ctx: HostContext,
  providerId: string,
): Promise<Record<string, unknown> | undefined> {
  const llm = ctx.get('llm') as HostLlm | undefined
  const configurable = llm?.listConfigurableProviders?.() ?? []
  const entry = configurable.find(candidate => candidate.provider === providerId)
  if (entry === undefined) return undefined
  const ns = typeof entry.settingsNs === 'string' ? entry.settingsNs : undefined
  if (ns === undefined) return undefined
  // #59：区分「settingsPath 未声明」与「声明为空数组」。后者 = 配置就在文档根上
  //（DSH 自带的两个 DeepSeek 提供商都是平铺配置），空路径 readPath 天然返回根本身；
  // 只有前者才回退旧的嵌套约定 ['providers', providerId]。此前空数组也被回退成嵌套
  // 取值，取到 undefined，面板对这类提供商一律误报「未在 DSH 中配置」。
  const path = Array.isArray(entry.settingsPath)
    ? entry.settingsPath.filter((segment): segment is string => typeof segment === 'string')
    : undefined
  const value = await readSettingsValue(ctx, ns)
  if (value === undefined) return undefined
  const profile = readPath(value, path ?? ['providers', providerId])
  return asRecord(profile)
}

/** Настройка плагина OpenCode Go в том виде, в каком её читает мост. */
interface OpenCodeGoProfile {
  readonly baseUrl: string
  /** Выбранный аккаунт (`apiKeyEnv` плагина); undefined = плагин его не назвал. */
  readonly selectedRef: string | undefined
  /** Ссылки на ключи всех аккаунтов — в том порядке, в котором их расставил пользователь. */
  readonly accountRefs: readonly string[]
}

/**
 * Прочитать настройку OpenCode Go из записей профиля хоста (#79).
 *
 * Плагин не входит в каталог настраиваемых провайдеров, но его Config целиком
 * волатилен, поэтому хост отдаёт его запись как есть: `enabled`, `accounts[]`
 * (`apiKeyEnv` каждого), выбранный `apiKeyEnv` и `baseURL`. Запись выделяется по id
 * (`opencode-go`, из bundle patch плагина), а форма значения перепроверяется —
 * по одному id чужую запись не принять.
 *
 * Выключенный плагин (`enabled: false`) читается как «не настроен»: его маршрут не
 * зарегистрирован, и судья не должен молча пользоваться его ключом. Форма не совпала
 * (чужой плагин под тем же id, иная версия с иными полями) — тоже «не настроен»:
 * панель его не предлагает, а названный вручную провайдер получает обычный ответ
 * «не настроен в DSH».
 */
async function readOpenCodeGoProfile(ctx: HostContext): Promise<OpenCodeGoProfile | undefined> {
  for (const descriptor of await readSettingsDescriptors(ctx)) {
    if (descriptor.ns !== OPENCODE_GO_ENTRY) continue
    const value = asRecord(descriptor.value)
    if (value === undefined || readBoolean(value, 'enabled') === false) continue
    const baseUrl = readString(value, 'baseURL')
    if (baseUrl === undefined || !Array.isArray(value.accounts)) continue
    const accountRefs: string[] = []
    for (const account of value.accounts) {
      const ref = readString(asRecord(account), 'apiKeyEnv')
      if (ref !== undefined) accountRefs.push(ref)
    }
    return { baseUrl, selectedRef: readString(value, 'apiKeyEnv'), accountRefs }
  }
  return undefined
}

/**
 * Ссылка на ключ аккаунта, которым пойдёт судья, — та же, что плагин берёт для
 * своих запросов (`accountRefOf` в dsh-opencode-go): выбранный, пока он есть среди
 * аккаунтов, иначе первый аккаунт; без аккаунтов — просто выбранный (плагин тогда
 * держит один ключ).
 */
function openCodeGoAccountRef(profile: OpenCodeGoProfile): string | undefined {
  if (profile.accountRefs.length === 0) return profile.selectedRef
  return profile.selectedRef !== undefined && profile.accountRefs.includes(profile.selectedRef)
    ? profile.selectedRef
    : profile.accountRefs[0]
}

/** Ключ провайдера из хранилища секретов хоста по ссылке `apiKeyEnv`. */
async function readProviderKey(ctx: HostContext, profile: Record<string, unknown> | undefined): Promise<string> {
  return readCredential(ctx, readString(profile, 'apiKeyEnv'))
}

/**
 * Значение ссылки на ключ в хранилище секретов хоста. Нет ссылки, сервиса или
 * значения — пустая строка (вызывающий называет это причиной отказа).
 */
async function readCredential(ctx: HostContext, ref: string | undefined): Promise<string> {
  if (ref === undefined) return ''
  const credentials = ctx.get('credentials') as HostCredentials | undefined
  if (credentials?.resolve === undefined) return ''
  try {
    const hit = await credentials.resolve(ref)
    const value = hit?.value
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/** Реквизиты провайдера, приведённые к одному виду; строка = текст ошибки. */
interface ProviderRekvisites {
  readonly baseUrl: string | undefined
  readonly apiKey: string
  readonly apiKeyEnv: string | undefined
  /** Модели из настроек провайдера — из них берётся замена пустому полю модели. */
  readonly modelIds: readonly string[]
  /**
   * System One 端点的专用推导值（#79 OpenCode Go：决策模型在另一个根上）；
   * undefined = 退回通用模板 `{baseURL}/systemone`。
   */
  readonly systemOneEndpoint: string | undefined
}

async function readProviderRekvisites(
  ctx: HostContext,
  providerId: string,
): Promise<ProviderRekvisites | string> {
  if (ctx.get('llm') === undefined) return message('misc.jevHostLlmUnavailable')
  // #79：маршрут `dsh-opencode-go` не входит в каталог — реквизиты берутся из записи плагина.
  const go = providerId === OPENCODE_GO_ROUTE ? await readOpenCodeGoProfile(ctx) : undefined
  if (go !== undefined) {
    const ref = openCodeGoAccountRef(go)
    return {
      baseUrl: go.baseUrl,
      apiKey: await readCredential(ctx, ref),
      apiKeyEnv: ref,
      // 决策模型不在插件设置里（面板的活体列表从网关目录读）：留空的模型字段不予代换。
      modelIds: [],
      systemOneEndpoint: openCodeGoSystemOneEndpoint(go.baseUrl),
    }
  }
  const profile = await readProviderProfile(ctx, providerId)
  if (profile === undefined) return message('misc.jevProviderNotConfigured', { provider: providerId })
  return {
    baseUrl: readString(profile, 'baseURL'),
    apiKey: await readProviderKey(ctx, profile),
    apiKeyEnv: readString(profile, 'apiKeyEnv'),
    modelIds: readModels(profile).map(item => item.id),
    systemOneEndpoint: undefined,
  }
}

/**
 * 目录条目：OpenCode Go 插件（#79）。两个协议的端点各推导各的——System One 走决策根
 * （`openCodeGoSystemOneEndpoint`），chat 走聊天根；两者同源，面板的同源守卫照常成立。
 */
function openCodeGoEntry(profile: OpenCodeGoProfile): JevProviderEntry {
  return {
    id: OPENCODE_GO_ROUTE,
    displayName: OPENCODE_GO_DISPLAY_NAME,
    baseUrl: profile.baseUrl,
    endpoint: trustedSystemOneEndpoint(profile.baseUrl, openCodeGoSystemOneEndpoint(profile.baseUrl)),
    chatEndpoint: chatCompletionsEndpoint(profile.baseUrl),
    // 决策模型不在设置里——面板「获取提供商的模型」从网关目录读。
    models: [],
  }
}

/**
 * System One 端点的推导值：提供商带专用值（#79 OpenCode Go）且它与 baseURL 同源时用它，
 * 否则通用模板 `{baseURL}/systemone`。专用值由路径改写而来，同源是它的前提而不是
 * 可选项——守卫对推导值与面板覆写值一视同仁。
 */
function trustedSystemOneEndpoint(baseUrl: string, dedicated: string | undefined): string | undefined {
  return dedicated !== undefined && isTrustedJevEndpoint(baseUrl, dedicated) ? dedicated : systemOneEndpoint(baseUrl)
}

/**
 * Каталог для панели: только провайдеры, настроенные в DSH, с шаблоном адреса
 * и моделями из настроек (без обращения к сети — живой список берётся отдельно).
 * Плюс OpenCode Go (#79) — адаптер вне каталога хоста, см. `readOpenCodeGoProfile`.
 *
 * Реестр хоста отдаёт и весь встроенный каталог pi-ai (anthropic, openai, google
 * и ещё три десятка видов) — их пользователь не настраивал, и в выпадающем списке
 * Jev им делать нечего. Признак «свой» хост сообщает сам: `declared = true`
 * у провайдера, объявленного в настройках, и `false` — у взятого из каталога
 * (функция `directoryEntries` в `dsh-llm-pi-ai`; там же видно, что объявленные
 * идут в конце списка, после встроенных).
 *
 * @param ctx - контекст плагина (доступ к сервисам хоста по имени).
 * @returns настроенные провайдеры с моделями; пустой список, если хост не отдал ничего.
 */
export async function readJevCatalog(ctx: HostContext): Promise<JevCatalog> {
  const llm = ctx.get('llm') as HostLlm | undefined
  const configurable = llm?.listConfigurableProviders?.() ?? []
  const declared: JevProviderEntry[] = []
  const withProfile: JevProviderEntry[] = []
  const every: JevProviderEntry[] = []
  for (const entry of configurable) {
    const id = typeof entry.provider === 'string' ? entry.provider : undefined
    if (id === undefined) continue
    const profile = await readProviderProfile(ctx, id)
    const baseUrl = readString(profile, 'baseURL')
    const item: JevProviderEntry = {
      id,
      displayName: readString(asRecord(entry), 'displayName') ?? readString(profile, 'displayName') ?? id,
      baseUrl,
      endpoint: baseUrl === undefined ? undefined : systemOneEndpoint(baseUrl),
      chatEndpoint: baseUrl === undefined ? undefined : chatCompletionsEndpoint(baseUrl),
      models: readModels(profile),
    }
    every.push(item)
    if (profile !== undefined) withProfile.push(item)
    // Признак «настроен»: хост пометил провайдера объявленным. Если признака нет
    // (другая версия хоста), считаем настроенным того, у кого нашлась запись в настройках.
    const flag = readBoolean(asRecord(entry), 'declared')
    if (flag === true || (flag === undefined && profile !== undefined)) declared.push(item)
  }
  // #79：OpenCode Go — отдельный адаптер, каталог его не отдаёт (см. шапку модуля).
  // Запись плагина читается через хост; провайдер считается настроенным, раз плагин
  // установлен и включён. Если будущая версия плагина начнёт регистрировать себя в
  // каталоге, цикл выше уже добавил его — дубль не нужен.
  if (!configurable.some(entry => entry.provider === OPENCODE_GO_ROUTE)) {
    const go = await readOpenCodeGoProfile(ctx)
    if (go !== undefined) {
      const item = openCodeGoEntry(go)
      every.push(item)
      withProfile.push(item)
      declared.push(item)
    }
  }
  if (declared.length > 0) return { providers: declared }
  if (withProfile.length > 0) return { providers: withProfile }
  if (every.length > 0) return { providers: every }
  // Запасной путь: хост не отдал настраиваемых провайдеров — показываем хотя бы маршруты.
  const providers: JevProviderEntry[] = []
  for (const route of llm?.listProviders?.() ?? []) {
    const id = readString(route as Record<string, unknown>, 'id')
    if (id === undefined) continue
    providers.push({
      id,
      displayName: readString(route as Record<string, unknown>, 'name') ?? id,
      baseUrl: undefined,
      endpoint: undefined,
      chatEndpoint: undefined,
      models: [],
    })
  }
  return { providers }
}

/**
 * 提供商的活体模型列表：`GET {baseURL}/models`，与裁决同一把密钥。
 * systemone 协议把列表收窄到 Jev 模型（名字带 jev）与目录自报 `type: "decision"` 的
 * 模型（#79：OpenCode Go 的 gemini-decision-1 等）——面板只提议真能以 System One
 * 协议应答的模型；chat 协议任何模型都能按 JSON 契约应答，因此整表下发、不做收窄。
 *
 * systemone 下若提供商没有这样的模型，则一个也不提议：其余模型不懂该协议，
 * 从它们里提示等于提示把裁决配坏。此时模型名手填——字段接受任意值。
 * 本函数不抛错：拒绝原因经 error 字段返回。
 * @param ctx - 插件上下文。
 * @param providerId - 所选 DSH 提供商。
 * @param protocol - 裁决协议；决定是否把列表收窄到 Jev 模型。
 */
export async function readProviderModels(
  ctx: HostContext,
  providerId: string,
  protocol: JevProtocol = 'systemone',
): Promise<JevModelList> {
  const rekvisites = await readProviderRekvisites(ctx, providerId)
  if (typeof rekvisites === 'string') return { models: [], filtered: false, error: rekvisites }
  if (rekvisites.baseUrl === undefined) {
    return {
      models: [],
      filtered: false,
      error: message('misc.jevProviderHasNoBaseUrl', { provider: providerId }),
    }
  }
  if (rekvisites.apiKey === '') {
    return {
      models: [],
      filtered: false,
      error: message('misc.jevProviderKeyMissing', { provider: providerId, ref: rekvisites.apiKeyEnv ?? '' }),
    }
  }
  const url = joinUrl(rekvisites.baseUrl, 'models')
  if (url === undefined) {
    return {
      models: [],
      filtered: false,
      error: message('misc.jevProviderHasNoBaseUrl', { provider: providerId }),
    }
  }
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${rekvisites.apiKey}` },
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) return { models: [], filtered: false, error: `HTTP ${response.status}` }
    const payload = (await response.json()) as { data?: unknown }
    const ids: string[] = []
    const modelTypes = new Map<string, string>()
    if (Array.isArray(payload.data)) {
      for (const entry of payload.data) {
        const record = asRecord(entry)
        const id = readString(record, 'id')
        if (id === undefined) continue
        ids.push(id)
        const type = readString(record, 'type')
        if (type !== undefined) modelTypes.set(id, type)
        // #79：目录自报 `type: "decision"` 的模型（OpenCode Go 的 gemini-decision-1 等）
        // 懂 System One，即便名字里没有 jev；类型信息同时用于排除显式 chat 模型。
      }
    }
    ids.sort((left, right) => left.localeCompare(right))
    // chat：任何模型都能按 JSON 契约应答（见 ./client.ts），无需收窄；
    // systemone：只留目录标为 decision 的模型，或目录未标类型且名字含 jev 的模型。
    // 明确 type=chat 的模型即使名字含 jev 也必须排除。宁可空列表也不把不懂
    // System One 协议的模型端上来（见上方说明）。
    if (protocol === 'chat') return { models: ids, filtered: false, error: undefined }
    const jevModels = ids.filter(id => {
      const type = modelTypes.get(id)
      return type === 'decision' || (type === undefined && /jev/i.test(id))
    })
    return { models: jevModels, filtered: true, error: undefined }
  } catch (error) {
    return {
      models: [],
      filtered: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** systemone 是否接受某个模型：完全由目录元数据判定。 */
export async function isSystemOneModel(ctx: HostContext, providerId: string, modelId: string): Promise<boolean> {
  const result = await readProviderModels(ctx, providerId, 'systemone')
  return result.models.includes(modelId)
}

/**
 * 组装 Jev 连接：地址取 Jev 设置或按所选协议从提供商推导，密钥取宿主密钥库的
 * `apiKeyEnv` 引用，模型取 Jev 设置或目录中 Compatible 的模型。
 * @param ctx - 插件上下文。
 * @param providerId - 所选 DSH 提供商；空 = 没有任何一方指定提供商。
 * @param model - 所选模型；空 = 用提供商的模型（见 `pickInheritedFallbackModel` / `pickFromCompatibleCatalog`）。
 * @param timeoutMs - 单次请求超时毫秒。
 * @param endpointOverride - Jev 设置里的地址；空 = 按提供商推导模板。
 * @param protocol - 裁决协议：systemone（默认）或 chat。
 * @returns 连接或错误文案（与 `parseJevPatch` 同一口径）。
 */
export async function resolveJevConnection(
  ctx: HostContext,
  providerId: string,
  model: string,
  timeoutMs: number,
  endpointOverride?: string,
  protocol: JevProtocol = 'systemone',
  inheritedModel = false,
): Promise<JevConnection | string> {
  // 提供商可能谁都没指定：面板、cordis.yml、会话路由都没有。
  if (providerId.trim() === '') return message('misc.jevProviderUnresolved')
  const rekvisites = await readProviderRekvisites(ctx, providerId)
  if (typeof rekvisites === 'string') return rekvisites
  // 模型字段留空 = 「用该提供商的模型」：systemone 下聊天模型答不了 System One
  // 协议，静默代换会把裁决悄悄配坏——不如让 Jev 带着可见原因回落纯规则；
  // chat 下任何模型都行，取其设置里的第一台。
  let chosenModel: string | undefined = model.trim()
  if (chosenModel === '') chosenModel = await pickInheritedFallbackModel(ctx, providerId, rekvisites.modelIds, protocol)
  else if (inheritedModel && protocol === 'systemone') {
    // 只读取一次目录并复用结果：目录已明确不兼容时，不能因后续瞬时失败又按名字回落。
    const catalog = await readProviderModels(ctx, providerId, 'systemone')
    if (catalog.error !== undefined) {
      // inheritedModel 在 systemone 下目录不可用也 fail-closed：不能按名字把未确认模型送进请求。
      chosenModel = undefined
    } else if (!catalog.models.includes(chosenModel)) {
      chosenModel = pickFromCompatibleCatalog(catalog.models, rekvisites.modelIds)
    }
  }
  if (chosenModel === undefined) return message('misc.jevModelNotPicked', { provider: providerId })
  const chosen = endpointOverride !== undefined && endpointOverride.trim() !== ''
    ? endpointOverride.trim()
    : undefined
  // 两协议共用同一守卫：宿主密钥只发往提供商 baseURL 同源，面板不得转投他处。
  if (chosen !== undefined && (rekvisites.baseUrl === undefined || !isTrustedJevEndpoint(rekvisites.baseUrl, chosen))) {
    return message('misc.jevEndpointOriginMismatch', { provider: providerId })
  }
  // systemone 优先用提供商自带的专用推导值（#79 OpenCode Go 的决策根），见 trustedSystemOneEndpoint。
  const endpoint = chosen ?? (rekvisites.baseUrl === undefined
    ? undefined
    : protocol === 'chat'
      ? chatCompletionsEndpoint(rekvisites.baseUrl)
      : trustedSystemOneEndpoint(rekvisites.baseUrl, rekvisites.systemOneEndpoint))
  if (endpoint === undefined) {
    return message('misc.jevProviderHasNoBaseUrl', { provider: providerId })
  }
  if (rekvisites.apiKey === '') {
    return message('misc.jevProviderKeyMissing', { provider: providerId, ref: rekvisites.apiKeyEnv ?? '' })
  }
  return { endpoint, apiKey: rekvisites.apiKey, model: chosenModel, timeoutMs, protocol }
}

/** 在目录 Compatible 列表中按 settings 顺序选模型；settings 为空时不代换。 */
function pickFromCompatibleCatalog(models: readonly string[], modelIds: readonly string[]): string | undefined {
  if (modelIds.length === 0) return undefined
  const compatible = new Set(models)
  return modelIds.find(id => compatible.has(id)) ?? models[0]
}

/** 继承模型 incompatible 后的回落：只从目录确认 Compatible 的模型中选。 */
async function pickInheritedFallbackModel(ctx: HostContext, providerId: string, modelIds: readonly string[], protocol: JevProtocol): Promise<string | undefined> {
  // settings 模型表为空 = 不代换（OpenCode Go 的特例 likewise）；只有 settings 有模型时
  // 才允许从目录 Compatible 列表中回落，避免把未配置的模型静默送进请求。
  if (modelIds.length === 0) return undefined
  if (protocol === 'chat') return modelIds[0]
  const result = await readProviderModels(ctx, providerId, 'systemone')
  // systemone 空 model 同样 fail-closed：目录不可用时不能按名字把未确认模型送进请求。
  if (result.error !== undefined) return undefined
  return pickFromCompatibleCatalog(result.models, modelIds)
}
