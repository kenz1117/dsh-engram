import { statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedJevConfig } from '../src/config.ts'
import type { HostContext } from '../src/jev/host.ts'
import {
  openCodeGoSystemOneEndpoint,
  readJevCatalog,
  readProviderModels,
  resolveJevConnection,
  systemOneEndpoint,
} from '../src/jev/host.ts'
import {
  canInheritJevTestSessionModel,
  effectiveJevConfig,
  jevConfigView,
  jevOverridePath,
  loadJevOverride,
  parseJevPatch,
  resolveJevField,
  selectJevTestEndpoint,
  selectJevTestModel,
  saveJevOverride,
} from '../src/jev/runtime.ts'

/**
 * Заглушка контекста хоста: адрес и ключ разрешаются лениво — при первом вопросе
 * судьи, — поэтому самой сборке судьи достаточно пустого доступа к сервисам.
 */
const hostStub: HostContext = { get: () => undefined }

/** База из cordis.yml: пустое перекрытие отдаёт её как есть, а три порога всегда берутся отсюда. */
const baseConfig: ResolvedJevConfig = {
  enabled: true,
  provider: 'aitunnel',
  model: 'jev-1',
  endpoint: undefined,
  protocol: 'systemone',
  timeoutMs: 3000,
  deferMergeAbove: 0.85,
  deferAcceptBelow: 0.15,
  contradictMinProbability: 0.8,
}

/**
 * Заглушка хоста для каталога провайдеров: `listConfigurableProviders` отдаёт и встроенные
 * виды, и объявленные; настройки содержат запись только для объявленного провайдера.
 */
function hostWithCatalog(options: {
  readonly declared?: boolean | undefined
  readonly configurable?: readonly Record<string, unknown>[]
  readonly routes?: readonly Record<string, unknown>[]
  readonly models?: readonly Record<string, unknown>[]
} = {}): HostContext {
  const configurable = options.configurable ?? [
    { provider: 'anthropic', displayName: 'anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], ...(options.declared === undefined ? {} : { declared: options.declared }) },
    { provider: 'aitunnel', displayName: 'aitunnel', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'aitunnel'], declared: true },
  ]
  return {
    get: (name: string) => {
      if (name === 'llm') {
        return {
          listConfigurableProviders: () => configurable,
          listProviders: () => options.routes ?? [{ id: 'deepseek', name: 'DeepSeek' }],
        }
      }
      if (name === 'settings') {
        return {
          describe: async () => [{
            ns: 'llm-pi-ai',
            value: {
              providers: {
                aitunnel: {
                  displayName: 'AITunnel',
                  baseURL: 'https://api.aitunnel.ru/v1',
                  apiKeyEnv: 'AITUNNEL_API_KEY',
                  models: options.models ?? [{ id: 'jev-1.13', name: 'Jev 1.13' }],
                },
              },
            },
          }],
        }
      }
      if (name === 'credentials') return { resolve: async () => ({ value: 'host-key' }) }
      return undefined
    },
  }
}

describe('readJevCatalog', () => {
  it('отсекает встроенный каталог хоста: остаются только настроенные провайдеры', async () => {
    const catalog = await readJevCatalog(hostWithCatalog())
    expect(catalog.providers.map(provider => provider.id)).toEqual(['aitunnel'])
    expect(catalog.providers[0]?.baseUrl).toBe('https://api.aitunnel.ru/v1')
    expect(catalog.providers[0]?.endpoint).toBe('https://api.aitunnel.ru/v1/systemone')
    // chat 协议的端点模板随目录一并下发，面板按当前协议取用（#59 chat 通道）。
    expect(catalog.providers[0]?.chatEndpoint).toBe('https://api.aitunnel.ru/v1/chat/completions')
    expect(catalog.providers[0]?.models).toEqual([{ id: 'jev-1.13', name: 'Jev 1.13' }])
  })

  it('признака declared нет (другая версия хоста): настроенным считается тот, у кого есть запись в настройках', async () => {
    const catalog = await readJevCatalog(hostWithCatalog({ declared: undefined }))
    // anthropic без признака и без записи в настройках отсекается, aitunnel (declared: true) остаётся.
    expect(catalog.providers.map(provider => provider.id)).toEqual(['aitunnel'])
  })

  it('хост не отдал настраиваемых провайдеров: падаем на маршруты, а не на пустой список', async () => {
    const catalog = await readJevCatalog(hostWithCatalog({ configurable: [] }))
    expect(catalog.providers.map(provider => provider.id)).toEqual(['deepseek'])
    expect(catalog.providers[0]?.displayName).toBe('DeepSeek')
  })

  // #59 回归：DSH 自带的 DeepSeek 提供商是平铺配置——settingsPath 声明为空数组、
  // baseURL 就在 ns 文档根上。修复前空数组被回退成 ['providers', providerId] 嵌套取值，
  // 取到 undefined，面板对这类提供商一律误报「未在 DSH 中配置」。
  it('#59 回归:settingsPath 空数组 = 配置在文档根上,照常读出 baseURL 与密钥', async () => {
    const host: HostContext = {
      get: (name: string) => {
        if (name === 'llm') {
          return {
            listConfigurableProviders: () => [{
              provider: 'deepseek',
              displayName: 'DeepSeek',
              settingsNs: 'llm-deepseek',
              settingsPath: [],
              declared: true,
            }],
          }
        }
        if (name === 'settings') {
          return {
            describe: async () => [{
              ns: 'llm-deepseek',
              value: {
                baseURL: 'https://api.deepseek.com/v1',
                apiKeyEnv: 'DEEPSEEK_KEY',
                models: [{ id: 'jev-1.13', name: 'Jev 1.13' }],
              },
            }],
          }
        }
        if (name === 'credentials') return { resolve: async () => ({ value: 'ds-key' }) }
        return undefined
      },
    }
    const catalog = await readJevCatalog(host)
    expect(catalog.providers.map(provider => provider.id)).toEqual(['deepseek'])
    expect(catalog.providers[0]?.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(catalog.providers[0]?.endpoint).toBe('https://api.deepseek.com/v1/systemone')
    expect(catalog.providers[0]?.chatEndpoint).toBe('https://api.deepseek.com/v1/chat/completions')
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'jev-1.13', type: 'decision' }] }) }
      }
      throw new Error('unexpected request')
    })
    const connection = await resolveJevConnection(host, 'deepseek', '', 3000)
    expect(connection).toEqual({
      endpoint: 'https://api.deepseek.com/v1/systemone',
      apiKey: 'ds-key',
      model: 'jev-1.13',
      timeoutMs: 3000,
      protocol: 'systemone',
    })
  })

  it('#59 回归:settingsPath 未声明才回退旧嵌套约定 [providers, providerId]', async () => {
    // 与 hostWithCatalog 同构，但 settingsPath 键整个缺失（旧版宿主）。
    const host: HostContext = {
      get: (name: string) => {
        if (name === 'llm') {
          return {
            listConfigurableProviders: () => [{
              provider: 'legacy',
              displayName: 'Legacy',
              settingsNs: 'llm-pi-ai',
              declared: true,
            }],
          }
        }
        if (name === 'settings') {
          return {
            describe: async () => [{
              ns: 'llm-pi-ai',
              value: {
                providers: {
                  legacy: {
                    baseURL: 'https://legacy.test/v1',
                    apiKeyEnv: 'LEGACY_KEY',
                    models: [{ id: 'jev-1', name: 'Jev 1' }],
                  },
                },
              },
            }],
          }
        }
        if (name === 'credentials') return { resolve: async () => ({ value: 'legacy-key' }) }
        return undefined
      },
    }
    const catalog = await readJevCatalog(host)
    expect(catalog.providers[0]?.baseUrl).toBe('https://legacy.test/v1')
  })
})

describe('loadJevOverride', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'engram-jev-runtime-'))
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  })

  it('файла перекрытия нет: пустое перекрытие, работает yml', () => {
    expect(loadJevOverride(dir)).toEqual({})
  })

  it('битый JSON: самолечение пустым перекрытием, без исключения', async () => {
    await writeFile(jevOverridePath(dir), '{ not json', 'utf8')
    expect(loadJevOverride(dir)).toEqual({})
  })

  it('валидный JSON, но не объект (число/строка/null): пустое перекрытие', async () => {
    await writeFile(jevOverridePath(dir), '42', 'utf8')
    expect(loadJevOverride(dir)).toEqual({})
    await writeFile(jevOverridePath(dir), '"text"', 'utf8')
    expect(loadJevOverride(dir)).toEqual({})
    await writeFile(jevOverridePath(dir), 'null', 'utf8')
    expect(loadJevOverride(dir)).toEqual({})
  })

  it('негодные по типу и неизвестные поля отбрасываются, годные остаются', async () => {
    await writeFile(
      jevOverridePath(dir),
      JSON.stringify({
        enabled: 'yes',
        provider: 123,
        model: 'panel-model',
        endpoint: 'https://panel.test/v1/systemone',
        timeoutMs: 1.5,
        unknown: 'ignored',
      }),
      'utf8',
    )
    expect(loadJevOverride(dir)).toEqual({
      model: 'panel-model',
      endpoint: 'https://panel.test/v1/systemone',
    })
  })

  it('поля старого формата (apiKey/baseUrl) игнорируются, о чём предупреждаем один раз', async () => {
    // Файл прежней версии: ключ и адрес плагин больше не хранит — их место занял выбор провайдера.
    await writeFile(
      jevOverridePath(dir),
      JSON.stringify({ enabled: true, apiKey: 'legacy-key', baseUrl: 'https://api.aitunnel.ru', model: 'jev-1.13' }),
      'utf8',
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(loadJevOverride(dir)).toEqual({ enabled: true, model: 'jev-1.13' })
      // Второе чтение того же файла: судья собирается на каждой записи, текст не должен повторяться.
      expect(loadJevOverride(dir)).toEqual({ enabled: true, model: 'jev-1.13' })
      const said = warn.mock.calls.map(call => String(call[0]))
      expect(said.filter(line => line.includes('jev-config.json') && line.includes('jev.apiKey'))).toHaveLength(1)
      expect(said.filter(line => line.includes('jev-config.json') && line.includes('jev.baseUrl'))).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('saveJevOverride', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'engram-jev-runtime-'))
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  })

  it('после сохранения читается тот же объект, права файла 0600', () => {
    const override = { enabled: false, provider: 'aitunnel', model: 'jev-2' }
    saveJevOverride(dir, override)
    expect(loadJevOverride(dir)).toEqual(override)
    // mode 与 0o777 取与：屏蔽文件类型位，只比权限位。
    // Windows 不维护 POSIX 权限位（stat 回报 0o666），断言仅对 POSIX 生效（#13 贡献者实录）。
    if (process.platform !== 'win32') {
      expect(statSync(jevOverridePath(dir)).mode & 0o777).toBe(0o600)
    }
  })
})

describe('parseJevPatch', () => {
  /** База слияния: проверяет сохранение отсутствующих полей и очистку пустой строкой. */
  const current = { enabled: true, provider: 'aitunnel', model: 'old-model', timeoutMs: 3000 }

  it('пустая правка: поверхностная копия current, все поля сохранены', () => {
    expect(parseJevPatch(current, {})).toEqual(current)
  })

  it('enabled не булево: правка отвергается целиком', () => {
    expect(parseJevPatch(current, { enabled: 'yes' })).toBe('invalid: jev.enabled 必须是布尔值')
  })

  it('provider не строка: правка отвергается целиком', () => {
    expect(parseJevPatch(current, { provider: 123 })).toBe('invalid: jev.provider 必须是字符串')
  })

  it('provider — пустая строка или пробелы: выбор снимается (Jev молча уходит в чистые правила)', () => {
    expect(parseJevPatch(current, { provider: '' })).toEqual({ ...current, provider: undefined, model: undefined })
    expect(parseJevPatch(current, { provider: '   ' })).toEqual({ ...current, provider: undefined, model: undefined })
  })

  it('provider непустой: сохраняется без крайних пробелов', () => {
    expect(parseJevPatch(current, { provider: '  aitunnel  ' })).toEqual({ ...current, provider: 'aitunnel' })
  })

  it('endpoint негодный (не URL или не http(s)): правка отвергается целиком', () => {
    expect(parseJevPatch(current, { endpoint: 'not-a-url' })).toBe('invalid: jev.endpoint 必须是 http(s) URL')
    expect(parseJevPatch(current, { endpoint: 'ftp://panel.test' })).toBe('invalid: jev.endpoint 必须是 http(s) URL')
  })

  it('endpoint годный http(s): сохраняется без крайних пробелов', () => {
    expect(parseJevPatch(current, { endpoint: ' http://panel.test/v1/systemone ' }))
      .toEqual({ ...current, endpoint: 'http://panel.test/v1/systemone' })
  })

  it('endpoint — пустая строка: адрес очищается, возвращается шаблон от провайдера', () => {
    const withEndpoint = { ...current, endpoint: 'https://panel.test/v1/systemone' }
    expect(parseJevPatch(withEndpoint, { endpoint: '' })).toEqual({ ...current, endpoint: undefined })
  })

  it('model пустой или не строка: пустая строка снимает выбор, не строка — отказ', () => {
    // Пустая строка означает «модель не выбрана» — так же, как и у провайдера.
    expect(parseJevPatch(current, { model: '   ' })).toEqual({ ...current, model: undefined })
    expect(parseJevPatch(current, { model: 42 })).toBe('invalid: jev.model 不能为空')
    expect(parseJevPatch(current, { model: ' m ' })).toEqual({ ...current, model: 'm' })
  })

  it('timeoutMs не целое или вне границ: правка отвергается; границы 1000/60000 проходят', () => {
    expect(parseJevPatch(current, { timeoutMs: 999 })).toBe('invalid: jev.timeoutMs 必须是 1000-60000 的整数毫秒')
    expect(parseJevPatch(current, { timeoutMs: 60001 })).toBe('invalid: jev.timeoutMs 必须是 1000-60000 的整数毫秒')
    expect(parseJevPatch(current, { timeoutMs: 1.5 })).toBe('invalid: jev.timeoutMs 必须是 1000-60000 的整数毫秒')
    expect(parseJevPatch(current, { timeoutMs: '3000' })).toBe('invalid: jev.timeoutMs 必须是 1000-60000 的整数毫秒')
    expect(parseJevPatch(current, { timeoutMs: 1000 })).toEqual({ ...current, timeoutMs: 1000 })
    expect(parseJevPatch(current, { timeoutMs: 60000 })).toEqual({ ...current, timeoutMs: 60000 })
  })

  it('негодное поле отвергает правку целиком: годные поля тоже не сохраняются', () => {
    const result = parseJevPatch(current, { model: 'good', timeoutMs: 1 })
    expect(result).toBe('invalid: jev.timeoutMs 必须是 1000-60000 的整数毫秒')
  })

  // #59 chat 通道：协议是面板可覆盖字段，非法值同样整条 patch 拒绝（all-or-nothing）。
  it('protocol 非法值(非字符串或未知名字):整条 patch 拒绝', () => {
    expect(parseJevPatch(current, { protocol: 'grpc' })).toBe('invalid: jev.protocol 必须是 systemone|chat')
    expect(parseJevPatch(current, { protocol: 'SYSTEMONE' })).toBe('invalid: jev.protocol 必须是 systemone|chat')
    expect(parseJevPatch(current, { protocol: 42 })).toBe('invalid: jev.protocol 必须是 systemone|chat')
    // 连带 годные 字段一并拒绝，保持 all-or-nothing。
    expect(parseJevPatch(current, { protocol: 'grpc', model: 'good' })).toBe('invalid: jev.protocol 必须是 systemone|chat')
  })

  it('protocol 合法值写入;空串清除选择(跟随 yml)', () => {
    expect(parseJevPatch(current, { protocol: 'chat' })).toEqual({ ...current, protocol: 'chat', model: undefined })
    expect(parseJevPatch(current, { protocol: ' systemone ' })).toEqual({ ...current, protocol: 'systemone' })
    const withProtocol = { ...current, protocol: 'chat' as const }
    expect(parseJevPatch(withProtocol, { protocol: '' })).toEqual({ ...current, model: undefined })
  })

  it('provider/protocol değiştiğinde eski model temizlenir; aynı patchte yeni model verilirse korunur', () => {
    expect(parseJevPatch(current, { provider: 'provider-b' })).toEqual({ ...current, provider: 'provider-b', model: undefined })
    expect(parseJevPatch(current, { provider: 'provider-b', model: 'model-b' })).toEqual({ ...current, provider: 'provider-b', model: 'model-b' })
    const chat = { ...current, protocol: 'chat' as const }
    expect(parseJevPatch(chat, { protocol: 'systemone' })).toEqual({ ...chat, protocol: 'systemone', model: undefined })
    expect(parseJevPatch(chat, { protocol: 'systemone', model: 'jev-model' })).toEqual({ ...chat, protocol: 'systemone', model: 'jev-model' })
  })

  it('以 base+override 的有效配置判断变更，不误删显式新 model', () => {
    const base = { ...baseConfig, provider: 'provider-a', model: 'base-model', protocol: 'chat' as const }
    const switched = parseJevPatch({}, { provider: 'provider-b', model: 'base-model', protocol: 'chat' }, base)
    expect(typeof switched).not.toBe('string')
    if (typeof switched !== 'string') {
      expect(switched.model).toBeUndefined()
      expect(effectiveJevConfig(base, switched).model).toBeUndefined()
    }
    const preserved = parseJevPatch({ model: 'explicit-model' }, { provider: 'provider-a', model: 'explicit-model', protocol: 'chat' }, base)
    expect(typeof preserved).not.toBe('string')
    if (typeof preserved !== 'string') expect(effectiveJevConfig(base, preserved).model).toBe('explicit-model')
  })

  it('空串覆盖项按清空后有效配置判断，不误删显式 model', () => {
    const base = { ...baseConfig, provider: 'yaml-provider', model: 'yaml-model', protocol: 'systemone' as const }
    const current = { model: 'explicit-model' }
    for (const patch of [{ provider: '' }, { protocol: '' }]) {
      const parsed = parseJevPatch(current, patch, base)
      if (typeof parsed === 'string') throw new Error(parsed)
      const after = effectiveJevConfig(base, parsed)
      expect(after.provider).toBe('yaml-provider')
      expect(after.protocol).toBe('systemone')
      expect(after.model).toBe('explicit-model')
    }
  })

  it('jev-test 切 provider/protocol 且 model 留空时让连接器选择', () => {
    const base = { ...baseConfig, provider: 'provider-a', model: 'old-a', protocol: 'chat' as const }
    expect(selectJevTestModel(base, { model: '' }, 'provider-b', 'chat')).toBe('')
    expect(selectJevTestModel(base, { model: 'new-model' }, 'provider-b', 'chat')).toBe('new-model')
    expect(selectJevTestModel(base, { model: '' }, 'provider-a', 'chat')).toBe('old-a')
  })

  it('jev-test session fallback 不误判 providerChanged，protocol 切换仍安全清空', () => {
    const base = { ...baseConfig, provider: undefined, model: 'yaml-model', protocol: 'systemone' as const }
    expect(selectJevTestModel(base, { model: '' }, 'session-provider', 'systemone', true)).toBe('yaml-model')
    expect(selectJevTestModel(base, { model: '' }, 'session-provider', 'chat', true)).toBe('')
  })

  it('jev-test 显式空 endpoint 让连接器推导模板，缺省才沿用已保存 endpoint', () => {
    const base = { ...baseConfig, endpoint: 'https://saved.test/v1/custom' }
    expect(selectJevTestEndpoint(base, { endpoint: '' })).toBeUndefined()
    expect(selectJevTestEndpoint(base, {})).toBe('https://saved.test/v1/custom')
    expect(selectJevTestEndpoint(base, { endpoint: ' https://new.test/v1/custom ' })).toBe('https://new.test/v1/custom')
  })

  it('jev-test 会话 model 继承同时要求 YAML 与有效 protocol 一致且 provider 未切换', () => {
    const yaml = { ...baseConfig, provider: 'p', model: 'm', protocol: 'chat' as const }
    const panelSwitched = { ...yaml, protocol: 'systemone' as const }
    expect(canInheritJevTestSessionModel(panelSwitched, yaml, 'p', 'chat', 'p', '')).toBe(false)
    const yamlSystemOne = { ...baseConfig, provider: undefined, model: undefined, protocol: 'systemone' as const }
    const panelChat = { ...yamlSystemOne, protocol: 'chat' as const }
    expect(canInheritJevTestSessionModel(panelChat, yamlSystemOne, 'p', 'chat', 'p', '')).toBe(false)
    const same = { ...baseConfig, provider: 'p', model: undefined, protocol: 'chat' as const }
    expect(canInheritJevTestSessionModel(same, same, 'p', 'chat', 'p', '')).toBe(true)
    expect(canInheritJevTestSessionModel(same, same, 'q', 'chat', 'q', '')).toBe(false)
  })
})

describe('effectiveJevConfig', () => {
  it('пустое перекрытие: база отдаётся как есть', () => {
    expect(effectiveJevConfig(baseConfig, {})).toEqual(baseConfig)
  })

  it('поля панели перекрывают базу, три порога всегда из базы', () => {
    const merged = effectiveJevConfig(baseConfig, {
      enabled: true,
      provider: 'panel-provider',
      model: 'panel-model',
      endpoint: 'https://panel.test/v1/systemone',
      timeoutMs: 5000,
    })
    expect(merged.provider).toBe('panel-provider')
    expect(merged.model).toBe('panel-model')
    expect(merged.endpoint).toBe('https://panel.test/v1/systemone')
    expect(merged.timeoutMs).toBe(5000)
    expect(merged.deferMergeAbove).toBe(0.85)
    expect(merged.deferAcceptBelow).toBe(0.15)
    expect(merged.contradictMinProbability).toBe(0.8)
  })

  it('провайдер и модель вправе остаться неназванными: enabled сохраняется, доопределение — в момент вопроса', () => {
    const noProvider = effectiveJevConfig({ ...baseConfig, provider: undefined }, { enabled: true })
    expect(noProvider.enabled).toBe(true)
    expect(noProvider.provider).toBeUndefined()
    const noModel = effectiveJevConfig({ ...baseConfig, model: undefined }, { enabled: true })
    expect(noModel.enabled).toBe(true)
    expect(noModel.model).toBeUndefined()
  })

  it('поле панели очищено: это «не названо», база из yml остаётся в силе', () => {
    const merged = effectiveJevConfig(baseConfig, { enabled: true, provider: '', model: '' })
    expect(merged.enabled).toBe(true)
    expect(merged.provider).toBe('aitunnel')
    expect(merged.model).toBe('jev-1')
  })

  it('панель выключает тумблер: Jev выключен', () => {
    const merged = effectiveJevConfig(baseConfig, { enabled: false })
    expect(merged.enabled).toBe(false)
  })

  // #59 chat 通道：protocol 是第六个面板可覆盖字段；覆盖文件（旧版）没有该键时
  // 合并语义 = 跟随 yml（base 的 protocol 在 resolveConfig 已落默认值 systemone）。
  it('protocol:面板覆盖优先,缺省继承 yml', () => {
    expect(effectiveJevConfig(baseConfig, { protocol: 'chat' }).protocol).toBe('chat')
    expect(effectiveJevConfig(baseConfig, {}).protocol).toBe('systemone')
    const chatBase = { ...baseConfig, protocol: 'chat' as const }
    expect(effectiveJevConfig(chatBase, {}).protocol).toBe('chat')
  })

  it('provider/protocol değiştiğinde baza modeli taşınmaz; explicite yeni model korunur', () => {
    const base = { ...baseConfig, provider: 'provider-a', model: 'model-a', protocol: 'chat' as const }
    expect(effectiveJevConfig(base, { provider: 'provider-a' }).model).toBe('model-a')
    expect(effectiveJevConfig(base, { provider: 'provider-b' }).model).toBeUndefined()
    expect(effectiveJevConfig(base, { protocol: 'systemone' }).model).toBeUndefined()
    expect(effectiveJevConfig(base, { provider: 'provider-b', model: 'model-b' }).model).toBe('model-b')
  })
})

describe('jevConfigView', () => {
  it('выбор провайдера и модели отдаётся как есть, ключа и адреса в виде нет', () => {
    const view = jevConfigView(baseConfig, {})
    expect(view.enabled).toBe(true)
    expect(view.provider).toBe('aitunnel')
    expect(view.model).toBe('jev-1')
    expect(view.endpoint).toBeUndefined()
    expect(view.protocol).toBe('systemone')
    expect(view.timeoutMs).toBe(3000)
    expect(view.deferMergeAbove).toBe(0.85)
    expect(view.deferAcceptBelow).toBe(0.15)
    expect(view.contradictMinProbability).toBe(0.8)
  })

  it('провайдер не назван: тумблер всё равно включён — провайдера подставит маршрут сессии', () => {
    const view = jevConfigView({ ...baseConfig, provider: undefined }, {})
    expect(view.enabled).toBe(true)
    expect(view.provider).toBeUndefined()
  })

  it('панель выбрала chat: вид показывает его, чтобы селектор не прыгал при перезагрузке', () => {
    expect(jevConfigView(baseConfig, { protocol: 'chat' }).protocol).toBe('chat')
  })
})

describe('resolveJevField', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'engram-jev-runtime-'))
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  })

  it('yml включён, выбор сделан, файла перекрытия нет: поставщик отдаёт судью', () => {
    const field = resolveJevField(hostStub, baseConfig, dir)
    expect(typeof field.resolveJudge()?.ask).toBe('function')
  })

  it('yml выключен: поставщик отдаёт undefined, судья не собирается', () => {
    expect(resolveJevField(hostStub, { ...baseConfig, enabled: false }, dir).resolveJudge()).toBeUndefined()
  })

  it('провайдер не назван никем: судья собирается, причину назовёт момент вопроса', () => {
    const field = resolveJevField(hostStub, { ...baseConfig, provider: undefined, model: undefined }, dir)
    expect(typeof field.resolveJudge()?.ask).toBe('function')
  })

  it('наследование маршрута сессии: читатель провайдера спрашивается не при сборке судьи, а при вопросе', async () => {
    let asked = 0
    const field = resolveJevField(hostWithCatalog(), { ...baseConfig, provider: undefined, model: undefined, protocol: 'chat' }, dir, () => {
      asked += 1
      return 'aitunnel'
    })
    const judge = field.resolveJudge()
    expect(typeof judge?.ask).toBe('function')
    expect(asked).toBe(0)
    let body: { model?: unknown } = {}
    let requestUrl = ''
    vi.stubGlobal('fetch', async (url: unknown, init: { body?: unknown }) => {
      requestUrl = String(url)
      body = JSON.parse(String(init.body)) as { model?: unknown }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '{"answers":{"q":{"p":0.5}}}' } }] }),
      }
    })
    await expect(judge?.ask('state', [{ id: 'q', instructions: 'judge' }])).resolves.toEqual({ q: 0.5 })
    expect(asked).toBe(1)
    expect(requestUrl).toBe('https://api.aitunnel.ru/v1/chat/completions')
    expect(body.model).toBe('jev-1.13')
  })

  it('панель выключает и включает тумблер: тот же поставщик следует за файлом, перезапуск не нужен', () => {
    const field = resolveJevField(hostStub, baseConfig, dir)
    expect(typeof field.resolveJudge()?.ask).toBe('function')
    saveJevOverride(dir, { enabled: false })
    expect(field.resolveJudge()).toBeUndefined()
    saveJevOverride(dir, { enabled: true })
    expect(typeof field.resolveJudge()?.ask).toBe('function')
  })

  it('панель добавляет выбор: без провайдера в yml судья всё равно собирается', async () => {
    saveJevOverride(dir, { enabled: true, provider: 'aitunnel', model: 'jev-1' })
    const field = resolveJevField(hostStub, { ...baseConfig, provider: undefined }, dir)
    expect(typeof field.resolveJudge()?.ask).toBe('function')
  })
})

describe('resolveJevField: 完整会话路由继承', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'engram-jev-session-route-'))
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  })

  function stubJevResponse(protocol: 'chat' | 'systemone') {
    const seen: { url: string; body: { model?: unknown } } = { url: '', body: {} }
    vi.stubGlobal('fetch', async (url: unknown, init: { body?: unknown }) => {
      seen.url = String(url)
      seen.body = JSON.parse(String(init.body)) as { model?: unknown }
      return {
        ok: true,
        status: 200,
        json: async () => protocol === 'chat'
          ? { choices: [{ message: { content: '{"answers":{"q":{"p":0.5}}}' } }] }
          : { answers: { q: { noul: 0.5 } } },
      }
    })
    return seen
  }

  async function askWithRoute(
    protocol: 'chat' | 'systemone',
    route: () => { provider: string; model: string } | string,
  ) {
    const field = resolveJevField(
      hostWithCatalog(),
      { ...baseConfig, provider: undefined, model: undefined, protocol },
      dir,
      route,
    )
    return field.resolveJudge()?.ask('state', [{ id: 'q', instructions: 'judge' }])
  }

  it('chat 继承当前会话的完整 provider+model，并直接断言请求体 model', async () => {
    const seen = stubJevResponse('chat')
    const answers = await askWithRoute('chat', () => ({ provider: 'aitunnel', model: 'current-chat-model' }))
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.url).toBe('https://api.aitunnel.ru/v1/chat/completions')
    expect(seen.body.model).toBe('current-chat-model')
  })

  it('面板显式 provider/model/endpoint 覆盖会话路由', async () => {
    saveJevOverride(dir, {
      enabled: true,
      provider: 'aitunnel',
      model: 'panel-model',
      endpoint: 'https://api.aitunnel.ru/v1/chat/completions',
    })
    const seen = stubJevResponse('chat')
    const answers = await askWithRoute('chat', () => ({ provider: 'other-provider', model: 'current-chat-model' }))
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.url).toBe('https://api.aitunnel.ru/v1/chat/completions')
    expect(seen.body.model).toBe('panel-model')
  })

  it('仅显式 provider 且与会话 provider 不同时，不继承跨 provider model', async () => {
    saveJevOverride(dir, { enabled: true, provider: 'aitunnel' })
    const seen = stubJevResponse('chat')
    const answers = await askWithRoute('chat', () => ({ provider: 'other-provider', model: 'current-chat-model' }))
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.body.model).toBe('jev-1.13')
  })

  it('仅显式 model 时仍优先于会话 model', async () => {
    saveJevOverride(dir, { enabled: true, model: 'panel-model' })
    const seen = stubJevResponse('chat')
    const answers = await askWithRoute('chat', () => ({ provider: 'aitunnel', model: 'current-chat-model' }))
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.body.model).toBe('panel-model')
  })

  it('resolveJudge 后换路由，首次提问读取最新完整路由', async () => {
    let current = { provider: 'aitunnel', model: 'first-model' }
    const field = resolveJevField(
      hostWithCatalog(),
      { ...baseConfig, provider: undefined, model: undefined, protocol: 'chat' },
      dir,
      () => current,
    )
    const judge = field.resolveJudge()
    current = { provider: 'aitunnel', model: 'second-model' }
    const seen = stubJevResponse('chat')
    const answers = await judge?.ask('state', [{ id: 'q', instructions: 'judge' }])
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.body.model).toBe('second-model')
  })

  it('面板 protocol 从 systemone 切到 chat 时不继承旧会话 model', async () => {
    const base = { ...baseConfig, provider: undefined, model: undefined, protocol: 'systemone' as const }
    await saveJevOverride(dir, { protocol: 'chat' })
    const field = resolveJevField(hostWithCatalog(), base, dir, () => ({ provider: 'aitunnel', model: 'jev-decision' }))
    const seen = stubJevResponse('chat')
    const answers = await field.resolveJudge()?.ask('state', [{ id: 'q', instructions: 'judge' }])
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.body.model).toBe('jev-1.13')
  })

  it('systemone 不把不兼容的聊天模型写入请求体，保留 JEV 安全回落', async () => {
    const seen: { url: string; body: { model?: unknown } } = { url: '', body: {} }
    vi.stubGlobal('fetch', async (url: unknown, init: { body?: unknown }) => {
      const target = String(url)
      if (target.endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'jev-1.13', type: 'decision' }] }) }
      }
      seen.url = target
      seen.body = JSON.parse(String(init.body)) as { model?: unknown }
      return { ok: true, status: 200, json: async () => ({ answers: { q: { noul: 0.5 } } }) }
    })
    const answers = await askWithRoute('systemone', () => ({ provider: 'aitunnel', model: 'chat-model' }))
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.url).toBe('https://api.aitunnel.ru/v1/systemone')
    expect(seen.body.model).toBe('jev-1.13')
  })

  it('systemone 不按名字绕过目录元数据校验', async () => {
    const seen: { url: string; body: { model?: unknown } } = { url: '', body: {} }
    vi.stubGlobal('fetch', async (url: unknown, init: { body?: unknown }) => {
      const target = String(url)
      if (target.endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'chat-model', type: 'chat' }, { id: 'jev-1.13', type: 'decision' }] }) }
      }
      seen.url = target
      seen.body = JSON.parse(String(init.body)) as { model?: unknown }
      return { ok: true, status: 200, json: async () => ({ answers: { q: { noul: 0.5 } } }) }
    })
    const answers = await askWithRoute('systemone', () => ({ provider: 'aitunnel', model: 'jev-unlisted' }))
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.url).toBe('https://api.aitunnel.ru/v1/systemone')
    expect(seen.body.model).toBe('jev-1.13')
  })

  it('systemone 继承和回落都不把目录 type=chat 的模型写入请求体', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: unknown, init: { method?: string }) => {
      const method = init.method ?? 'GET'
      requests.push(`${method} ${String(url)}`)
      if (String(url).endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [
          { id: 'jev-chat', type: 'chat' },
          { id: 'chat-model', type: 'chat' },
        ] }) }
      }
      throw new Error('unexpected systemone request')
    })
    const host = hostWithCatalog({ models: [
      { id: 'jev-chat', name: 'Jev Chat' },
      { id: 'chat-model', name: 'Chat Model' },
    ] })
    const inheritedChat = await resolveJevConnection(host, 'aitunnel', 'chat-model', 3000, undefined, 'systemone', true)
    const inheritedJevNamed = await resolveJevConnection(host, 'aitunnel', 'jev-chat', 3000, undefined, 'systemone', true)
    expect(typeof inheritedChat).toBe('string')
    expect(typeof inheritedJevNamed).toBe('string')
    expect(requests.some(request => request.startsWith('POST'))).toBe(false)
  })

  it('systemone 目录先负后瞬时失败也不得按名字回落', async () => {
    let catalogCalls = 0
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: unknown, init: { method?: string }) => {
      const target = String(url)
      if (target.endsWith('/models')) {
        catalogCalls++
        if (catalogCalls === 1) {
          return { ok: true, status: 200, json: async () => ({ data: [
            { id: 'jev-chat', type: 'chat' },
            { id: 'chat-model', type: 'chat' },
          ] }) }
        }
        throw new Error('transient catalog failure')
      }
      requests.push(`${init.method ?? 'GET'} ${target}`)
      throw new Error('unexpected systemone request')
    })
    const host = hostWithCatalog({ models: [{ id: 'jev-chat', name: 'Jev Chat' }] })
    const result = await resolveJevConnection(host, 'aitunnel', 'jev-chat', 3000, undefined, 'systemone', true)
    expect(typeof result).toBe('string')
    expect(catalogCalls).toBe(1)
    expect(requests.some(request => request.startsWith('POST'))).toBe(false)
  })

  it('systemone 跨调用目录瞬时失败也 fail-closed', async () => {
    let catalogCalls = 0
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).endsWith('/models')) {
        catalogCalls++
        if (catalogCalls === 1) {
          return { ok: true, status: 200, json: async () => ({ data: [{ id: 'jev-chat', type: 'chat' }] }) }
        }
        throw new Error('transient catalog failure')
      }
      throw new Error('unexpected systemone request')
    })
    const host = hostWithCatalog({ models: [{ id: 'jev-chat', name: 'Jev Chat' }] })
    const first = await resolveJevConnection(host, 'aitunnel', 'jev-chat', 3000, undefined, 'systemone', true)
    const second = await resolveJevConnection(host, 'aitunnel', 'jev-chat', 3000, undefined, 'systemone', true)
    expect(typeof first).toBe('string')
    expect(typeof second).toBe('string')
    expect(catalogCalls).toBe(2)
  })

  it('systemone 回落可使用目录中但不在 settings 的 Compatible 模型', async () => {
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [
          { id: 'chat-model', type: 'chat' },
          { id: 'jev-directory', type: 'decision' },
        ] }) }
      }
      throw new Error('unexpected systemone request')
    })
    const host = hostWithCatalog({ models: [{ id: 'chat-model', name: 'Chat Model' }] })
    const connection = await resolveJevConnection(host, 'aitunnel', 'chat-model', 3000, undefined, 'systemone', true)
    expect(typeof connection).not.toBe('string')
    if (typeof connection !== 'string') expect(connection.model).toBe('jev-directory')
  })

  it('systemone 继承目录 type=decision 的会话模型', async () => {
    const seen: { url: string; body: { model?: unknown } } = { url: '', body: {} }
    vi.stubGlobal('fetch', async (url: unknown, init: { body?: unknown }) => {
      const target = String(url)
      if (target.endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'decision-model', type: 'decision' }] }) }
      }
      seen.url = target
      seen.body = JSON.parse(String(init.body)) as { model?: unknown }
      return { ok: true, status: 200, json: async () => ({ answers: { q: { noul: 0.5 } } }) }
    })
    const answers = await askWithRoute('systemone', () => ({ provider: 'aitunnel', model: 'decision-model' }))
    expect(answers).toEqual({ q: 0.5 })
    expect(seen.url).toBe('https://api.aitunnel.ru/v1/systemone')
    expect(seen.body.model).toBe('decision-model')
  })
})

describe('resolveJevConnection: провайдер и модель доопределяются лениво', () => {
  it('модель не названа: берётся первый Compatible Jev-модель из каталога', async () => {
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'jev-1.13', type: 'decision' }] }) }
      }
      throw new Error('unexpected request')
    })
    const connection = await resolveJevConnection(hostWithCatalog(), 'aitunnel', '', 3000)
    expect(connection).toEqual({
      endpoint: 'https://api.aitunnel.ru/v1/systemone',
      apiKey: 'host-key',
      model: 'jev-1.13',
      timeoutMs: 3000,
      protocol: 'systemone',
    })
  })

  it('systemone 空 model 目录不可用时 fail-closed，不按名字选型', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('catalog down')
    })
    const host = hostWithCatalog({ models: [{ id: 'jev-chat', name: 'Jev Chat' }] })
    const result = await resolveJevConnection(host, 'aitunnel', '', 3000)
    expect(typeof result).toBe('string')
  })

  it('systemone 空 model 不按名字选目录 type=chat 的模型', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: unknown, init: { method?: string }) => {
      const method = init.method ?? 'GET'
      requests.push(`${method} ${String(url)}`)
      if (String(url).endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'jev-chat', type: 'chat' }] }) }
      }
      throw new Error('unexpected systemone request')
    })
    const host = hostWithCatalog({ models: [{ id: 'jev-chat', name: 'Jev Chat' }] })
    const result = await resolveJevConnection(host, 'aitunnel', '', 3000)
    expect(typeof result).toBe('string')
    expect(requests.some(request => request.endsWith('/models'))).toBe(true)
    expect(requests.some(request => request.startsWith('POST'))).toBe(false)
  })

  it('модель названа вручную: подстановка не перебивает имя, данное пользователем', async () => {
    const connection = await resolveJevConnection(hostWithCatalog(), 'aitunnel', 'systemone-2', 3000)
    expect(connection).toMatchObject({ model: 'systemone-2' })
  })

  it('у провайдера нет Jev-моделей: чужая модель не подставляется, причина названа', async () => {
    const host = hostWithCatalog({ models: [{ id: 'gpt-4o', name: 'GPT-4o' }] })
    const result = await resolveJevConnection(host, 'aitunnel', '', 3000)
    expect(typeof result).toBe('string')
    expect(result).toContain('JEV')
  })

  it('провайдера не назвал никто: причина вместо соединения', async () => {
    const result = await resolveJevConnection(hostWithCatalog(), '', 'jev-1.13', 3000)
    expect(typeof result).toBe('string')
    expect(result).toContain('Jev')
    expect(result).not.toContain('aitunnel')
  })

  // #59 chat 通道：端点推导为 {baseURL}/chat/completions，模型兜底不再要求 jev 前缀。
  it('chat 协议:端点推导 chat/completions,模型兜底取第一台(无 jev 前缀要求)', async () => {
    const host = hostWithCatalog({ models: [{ id: 'gpt-4o', name: 'GPT-4o' }, { id: 'claude-3', name: 'Claude' }] })
    const connection = await resolveJevConnection(host, 'aitunnel', '', 3000, undefined, 'chat')
    expect(connection).toEqual({
      endpoint: 'https://api.aitunnel.ru/v1/chat/completions',
      apiKey: 'host-key',
      // 顺序不重排：用户排在设置前面的那台优先。
      model: 'gpt-4o',
      timeoutMs: 3000,
      protocol: 'chat',
    })
  })

  it('chat 协议:同源守卫不变,跨 origin 的覆写仍被拒绝', async () => {
    const result = await resolveJevConnection(
      hostWithCatalog(),
      'aitunnel',
      'gpt-4o',
      3000,
      'https://attacker.invalid/v1/chat/completions',
      'chat',
    )
    expect(typeof result).toBe('string')
    expect(result).toContain('同源')
  })
})

describe('readProviderModels: в подсказки идут только Jev-модели', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  /** Живой список моделей провайдера подменяется: наружу теста сеть не выходит. */
  const respond = (ids: readonly string[]): void => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: ids.map(id => ({ id })) }),
    }))
  }

  it('Jev-модели есть: список сужается до них', async () => {
    respond(['gpt-4o', 'jev-1.13'])
    const list = await readProviderModels(hostWithCatalog(), 'aitunnel')
    expect(list).toEqual({ models: ['jev-1.13'], filtered: true, error: undefined })
  })

  it('目录显式 type=chat 不因名字含 jev 而保留', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [
        { id: 'jev-chat', type: 'chat' },
        { id: 'jev-decision', type: 'decision' },
        { id: 'jev-untyped' },
      ] }),
    }))
    const list = await readProviderModels(hostWithCatalog(), 'aitunnel')
    expect(list.models).toEqual(['jev-decision', 'jev-untyped'])
  })

  it('Jev-моделей нет: не предлагается ничего — остальные протокол не понимают', async () => {
    respond(['gpt-4o', 'claude-3'])
    const list = await readProviderModels(hostWithCatalog(), 'aitunnel')
    expect(list).toEqual({ models: [], filtered: true, error: undefined })
  })

  // #59 chat 通道：chat 下任何模型都能按 JSON 契约应答，列表整表下发、不收窄。
  it('chat 协议:整表下发,不按 jev 前缀收窄', async () => {
    respond(['gpt-4o', 'jev-1.13', 'claude-3'])
    const list = await readProviderModels(hostWithCatalog(), 'aitunnel', 'chat')
    expect(list).toEqual({ models: ['claude-3', 'gpt-4o', 'jev-1.13'], filtered: false, error: undefined })
  })
})

// ---- #79：DSH 插件 dsh-opencode-go（OpenCode Go 适配器）接入裁决 ----

/**
 * 裁剪后的 `GET https://opencode.ai/inference/go/v1/models` 应答，2026-12-18 实抓
 * （该目录无需鉴权）：两行 chat 与全部非 chat 行，每行只留 `type` 与 `api.*.base_url`
 * ——桥接层读的就是这两项，取舍理由也系于它们。
 */
interface GoModelRow {
  readonly id: string
  readonly type: string
  readonly api: Record<string, { base_url: string }>
}

const GO_MODEL_LIST: { object: string; data: readonly GoModelRow[] } = {
  object: 'list',
  data: [
    { id: 'deepseek-v4.1-flash', type: 'chat', api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } } },
    { id: 'deepseek-v4-pro', type: 'chat', api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } } },
    { id: 'jev-1.14', type: 'decision', api: { systemone: { base_url: 'https://opencode.ai/inference/go/systemone/v1' } } },
    { id: 'gemini-decision-1', type: 'decision', api: { systemone: { base_url: 'https://opencode.ai/inference/go/systemone/v1' } } },
    { id: 'gpt-6-luna-decision', type: 'decision', api: { systemone: { base_url: 'https://opencode.ai/inference/go/systemone/v1' } } },
    { id: 'text-embedding-3-small', type: 'embedding', api: { embeddings: { base_url: 'https://opencode.ai/inference/go/openai/v1' } } },
    { id: 'qwen3-embedding-8b', type: 'embedding', api: { embeddings: { base_url: 'https://opencode.ai/inference/go/openai/v1' } } },
    { id: 'gemini-embedding-2', type: 'embedding', api: { embeddings: { base_url: 'https://opencode.ai/inference/go/openai/v1' } } },
    { id: 'gemini-decision-2', type: 'decision', api: { systemone: { base_url: 'https://opencode.ai/inference/go/systemone/v1' } } },
  ],
}

/** 宿主密钥库里按引用名存的值：两个账号各一把。 */
const GO_KEYS: Readonly<Record<string, string>> = { OPENCODE_GO_KEY: 'key-main', OPENCODE_GO_BACKUP_KEY: 'key-backup' }

/** 插件 0.7.0 的设置形状（Config 全字段 volatile，宿主 describe() 原样交出）。 */
function goConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    transport: 'http',
    apiKeyEnv: 'OPENCODE_GO_KEY',
    accounts: [
      { id: 'main', name: 'Main', apiKeyEnv: 'OPENCODE_GO_KEY', enabled: true },
      { id: 'backup', name: 'Backup', apiKeyEnv: 'OPENCODE_GO_BACKUP_KEY' },
    ],
    baseURL: 'https://opencode.ai/inference/go/v1',
    modelVisibility: {},
    ...overrides,
  }
}

/**
 * 带 dsh-opencode-go 插件的宿主桩：适配器只注册路由 `dsh-opencode-go`——可配置提供商
 * 目录里没有它——它的设置则是 `settings.describe()` 里的配置条目 `opencode-go`。
 */
function hostWithOpenCodeGo(options: {
  readonly go?: Record<string, unknown> | undefined
  readonly goNs?: string
  readonly keys?: Readonly<Record<string, string>>
  readonly configurable?: readonly Record<string, unknown>[]
  /** 其余插件的配置条目（例如 llm-pi-ai），排在 opencode-go 之前。 */
  readonly descriptors?: readonly Record<string, unknown>[]
} = {}): HostContext {
  const descriptors = [...(options.descriptors ?? [])]
  if (options.go !== undefined) descriptors.push({ ns: options.goNs ?? 'opencode-go', value: options.go })
  // 服务对象只建一次：测试可以替换已交出的 credentials 服务的 resolve。
  const credentials = { resolve: async (ref: string) => ({ value: options.keys?.[ref] }) }
  return {
    get: (name: string) => {
      if (name === 'llm') {
        return {
          listConfigurableProviders: () => options.configurable ?? [],
          listProviders: () => [{ id: 'dsh-opencode-go', name: 'OpenCode Go' }],
        }
      }
      if (name === 'settings') return { describe: async () => descriptors }
      if (name === 'credentials') return credentials
      return undefined
    },
  }
}

/** 另一个已配置的普通提供商（aitunnel via llm-pi-ai），用来对照目录里的先后与共存。 */
const AITUNNEL = {
  configurable: { provider: 'aitunnel', displayName: 'aitunnel', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'aitunnel'], declared: true },
  descriptor: {
    ns: 'llm-pi-ai',
    value: {
      providers: {
        aitunnel: { displayName: 'AITunnel', baseURL: 'https://api.aitunnel.ru/v1', apiKeyEnv: 'AITUNNEL_API_KEY', models: [{ id: 'jev-1.13', name: 'Jev 1.13' }] },
      },
    },
  },
} as const

describe('OpenCode Go (#79): readJevCatalog', () => {
  it('插件已启用：dsh-opencode-go 进入目录，排在普通提供商之后，两协议端点各推导各的', async () => {
    const catalog = await readJevCatalog(hostWithOpenCodeGo({
      go: goConfig(),
      descriptors: [AITUNNEL.descriptor],
      configurable: [AITUNNEL.configurable],
    }))
    expect(catalog.providers.map(provider => provider.id)).toEqual(['aitunnel', 'dsh-opencode-go'])
    expect(catalog.providers[1]).toEqual({
      id: 'dsh-opencode-go',
      displayName: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/inference/go/v1',
      // 决策模型在网关的另一个根上：不是通用模板 …/go/v1/systemone。
      endpoint: 'https://opencode.ai/inference/go/systemone/v1/systemone',
      chatEndpoint: 'https://opencode.ai/inference/go/v1/chat/completions',
      // 决策模型不在插件设置里——面板从网关目录取活体列表。
      models: [],
    })
  })

  it('只有 OpenCode Go 一个提供商：目录非空，不再退到路由清单', async () => {
    const catalog = await readJevCatalog(hostWithOpenCodeGo({ go: goConfig() }))
    expect(catalog.providers.map(provider => provider.id)).toEqual(['dsh-opencode-go'])
  })

  it('插件已关闭（enabled: false）：不进目录——它的路由没注册，裁决不该悄悄用它的密钥', async () => {
    const catalog = await readJevCatalog(hostWithOpenCodeGo({
      go: goConfig({ enabled: false }),
      descriptors: [AITUNNEL.descriptor],
      configurable: [AITUNNEL.configurable],
    }))
    expect(catalog.providers.map(provider => provider.id)).toEqual(['aitunnel'])
  })

  it('没有这个插件的配置条目：目录与从前一样', async () => {
    const catalog = await readJevCatalog(hostWithOpenCodeGo({
      descriptors: [AITUNNEL.descriptor],
      configurable: [AITUNNEL.configurable],
    }))
    expect(catalog.providers.map(provider => provider.id)).toEqual(['aitunnel'])
  })

  it('同一个条目 id 下是别的形状（没有 accounts / baseURL）：不当 OpenCode Go 收', async () => {
    const catalog = await readJevCatalog(hostWithOpenCodeGo({
      go: { enabled: true, baseURL: 'https://example.test/v1' },
      descriptors: [AITUNNEL.descriptor],
      configurable: [AITUNNEL.configurable],
    }))
    expect(catalog.providers.map(provider => provider.id)).toEqual(['aitunnel'])
  })

  it('条目 id 被手工改过：不认识——目录里只剩路由清单的兜底项，没有地址模板', async () => {
    const catalog = await readJevCatalog(hostWithOpenCodeGo({ go: goConfig(), goNs: 'my-go' }))
    expect(catalog.providers).toEqual([{
      id: 'dsh-opencode-go',
      displayName: 'OpenCode Go',
      baseUrl: undefined,
      endpoint: undefined,
      chatEndpoint: undefined,
      models: [],
    }])
  })

  it('目录自己已经交出这个提供商（插件将来自行注册）：不重复添加', async () => {
    const self = {
      provider: 'dsh-opencode-go',
      displayName: 'OpenCode Go',
      settingsNs: 'llm-opencode-go',
      settingsPath: [],
      declared: true,
    }
    const catalog = await readJevCatalog(hostWithOpenCodeGo({
      go: goConfig(),
      configurable: [self],
      descriptors: [{ ns: 'llm-opencode-go', value: { baseURL: 'https://opencode.ai/inference/go/v1', apiKeyEnv: 'OPENCODE_GO_KEY' } }],
    }))
    expect(catalog.providers.map(provider => provider.id)).toEqual(['dsh-opencode-go'])
  })
})

describe('openCodeGoSystemOneEndpoint', () => {
  it('聊天根 → 决策根 + 协议路径', () => {
    expect(openCodeGoSystemOneEndpoint('https://opencode.ai/inference/go/v1'))
      .toBe('https://opencode.ai/inference/go/systemone/v1/systemone')
  })

  it('结尾斜杠与查询串不碍事', () => {
    expect(openCodeGoSystemOneEndpoint('https://opencode.ai/inference/go/v1/'))
      .toBe('https://opencode.ai/inference/go/systemone/v1/systemone')
    expect(openCodeGoSystemOneEndpoint('https://opencode.ai/inference/go/v1?x=1#frag'))
      .toBe('https://opencode.ai/inference/go/systemone/v1/systemone')
  })

  it('根已经是决策根：只拼协议路径', () => {
    expect(openCodeGoSystemOneEndpoint('https://opencode.ai/inference/go/systemone/v1'))
      .toBe('https://opencode.ai/inference/go/systemone/v1/systemone')
  })

  it('自定义网关按同一规则改写（镜像了网关路径布局的反代成立，其余由用户覆写）', () => {
    expect(openCodeGoSystemOneEndpoint('http://127.0.0.1:8787/go/v1'))
      .toBe('http://127.0.0.1:8787/go/systemone/v1/systemone')
  })

  it('结尾不是 /v1 的根不猜：undefined，调用方退回通用模板', () => {
    expect(openCodeGoSystemOneEndpoint('https://opencode.ai/inference/go')).toBeUndefined()
    expect(openCodeGoSystemOneEndpoint('https://example.test/v1beta')).toBeUndefined()
    expect(openCodeGoSystemOneEndpoint('not a url')).toBeUndefined()
    expect(openCodeGoSystemOneEndpoint('ftp://example.test/go/v1')).toBeUndefined()
  })

  it('静态规则与网关目录自报的决策根一致（目录里每一台决策模型）', () => {
    for (const row of GO_MODEL_LIST.data) {
      if (row.type !== 'decision') continue
      expect(openCodeGoSystemOneEndpoint('https://opencode.ai/inference/go/v1'))
        .toBe(systemOneEndpoint(row.api.systemone?.base_url ?? ''))
    }
  })
})

describe('resolveJevConnection: OpenCode Go', () => {
  it('地址走决策根，密钥取所选账号的那把', async () => {
    const connection = await resolveJevConnection(
      hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS }),
      'dsh-opencode-go',
      'gemini-decision-1',
      3000,
    )
    expect(connection).toEqual({
      endpoint: 'https://opencode.ai/inference/go/systemone/v1/systemone',
      apiKey: 'key-main',
      model: 'gemini-decision-1',
      timeoutMs: 3000,
      protocol: 'systemone',
    })
  })

  it('所选账号已不在账号表里：用第一个账号（与插件请求时的 accountRefOf 同口径）', async () => {
    const asked: string[] = []
    const host = hostWithOpenCodeGo({ go: goConfig({ apiKeyEnv: 'REMOVED_ACCOUNT' }) })
    const credentials = (host.get('credentials') as { resolve: (ref: string) => Promise<{ value: string | undefined }> })
    credentials.resolve = async (ref: string) => {
      asked.push(ref)
      return { value: GO_KEYS[ref] }
    }
    const connection = await resolveJevConnection(host, 'dsh-opencode-go', 'jev-1.14', 3000)
    expect(asked).toEqual(['OPENCODE_GO_KEY'])
    expect(connection).toMatchObject({ apiKey: 'key-main', model: 'jev-1.14' })
  })

  it('没有账号表：密钥按顶层引用解析（插件此时只持有这一把）', async () => {
    const connection = await resolveJevConnection(
      hostWithOpenCodeGo({ go: goConfig({ accounts: [] }), keys: GO_KEYS }),
      'dsh-opencode-go',
      'gemini-decision-2',
      3000,
    )
    expect(connection).toMatchObject({ apiKey: 'key-main' })
  })

  it('密钥库里没有这把钥匙：原因带引用名', async () => {
    const result = await resolveJevConnection(
      hostWithOpenCodeGo({ go: goConfig(), keys: {} }),
      'dsh-opencode-go',
      'jev-1.14',
      3000,
    )
    expect(typeof result).toBe('string')
    expect(result).toContain('OPENCODE_GO_KEY')
  })

  it('OpenCode Go 空 model 即使目录有 decision 也不代换', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: unknown) => {
      requests.push(String(url))
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'jev-directory', type: 'decision' }] }) }
    })
    const host = hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS })
    const result = await resolveJevConnection(host, 'dsh-opencode-go', '', 3000)
    expect(typeof result).toBe('string')
    expect(requests).toEqual([])
  })

  it('模型没填：不从设置里代换（插件设置里没有模型表），原因点名', async () => {
    const result = await resolveJevConnection(
      hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS }),
      'dsh-opencode-go',
      '',
      3000,
    )
    expect(typeof result).toBe('string')
    expect(result).toContain('Jev')
  })

  it('chat 协议：地址走聊天根，与通用规则一致', async () => {
    const connection = await resolveJevConnection(
      hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS }),
      'dsh-opencode-go',
      'deepseek-v4.1-flash',
      3000,
      undefined,
      'chat',
    )
    expect(connection).toMatchObject({
      endpoint: 'https://opencode.ai/inference/go/v1/chat/completions',
      protocol: 'chat',
    })
  })

  it('同源守卫照旧：覆写到异 origin 被拒', async () => {
    const result = await resolveJevConnection(
      hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS }),
      'dsh-opencode-go',
      'jev-1.14',
      3000,
      'https://attacker.invalid/go/systemone/v1/systemone',
    )
    expect(typeof result).toBe('string')
    expect(result).toContain('同源')
  })

  it('插件已关闭 / 没有配置条目：按「未在 DSH 中配置」回答', async () => {
    for (const go of [goConfig({ enabled: false }), undefined]) {
      const result = await resolveJevConnection(
        hostWithOpenCodeGo({ go, keys: GO_KEYS }),
        'dsh-opencode-go',
        'jev-1.14',
        3000,
      )
      expect(typeof result).toBe('string')
      expect(result).toContain('dsh-opencode-go')
    }
  })

  it('会话跑在 dsh-opencode-go 路由上：没点名提供商的裁决照样落到决策根', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'engram-jev-go-'))
    const asked: string[] = []
    let authorization = ''
    vi.stubGlobal('fetch', async (url: unknown, init: { headers?: Record<string, string> }) => {
      asked.push(String(url))
      authorization = init.headers?.Authorization ?? ''
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'gemini-decision-1', answers: { same: { type: 'noul', noul: 0.91 } } }),
      }
    })
    try {
      // 面板只选了模型；提供商由会话路由回落给出。
      saveJevOverride(dir, { enabled: true, model: 'gemini-decision-1' })
      const field = resolveJevField(
        hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS }),
        { ...baseConfig, provider: undefined },
        dir,
        () => 'dsh-opencode-go',
      )
      const answers = await field.resolveJudge()?.ask('two records side by side', [{ id: 'same', instructions: 'same fact?' }])
      expect(answers).toEqual({ same: 0.91 })
      expect(asked).toEqual(['https://opencode.ai/inference/go/systemone/v1/systemone'])
      expect(authorization).toBe('Bearer key-main')
    } finally {
      vi.unstubAllGlobals()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('readProviderModels: OpenCode Go 目录里的决策模型', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  /** 网关 `/models` 的应答换成给定目录，并记下请求地址与鉴权头；测试不出网。 */
  const respond = (listing: unknown): { urls: string[]; authorization: string } => {
    const seen = { urls: [] as string[], authorization: '' }
    vi.stubGlobal('fetch', async (url: unknown, init: { headers?: Record<string, string> }) => {
      seen.urls.push(String(url))
      seen.authorization = init.headers?.Authorization ?? ''
      return { ok: true, status: 200, json: async () => listing }
    })
    return seen
  }

  it('systemone：名字带 jev 的 + 目录标为 decision 的；embedding 与 chat 不提议', async () => {
    const seen = respond(GO_MODEL_LIST)
    const list = await readProviderModels(
      hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS }),
      'dsh-opencode-go',
    )
    expect(list).toEqual({
      models: ['gemini-decision-1', 'gemini-decision-2', 'gpt-6-luna-decision', 'jev-1.14'],
      filtered: true,
      error: undefined,
    })
    // 目录从聊天根取（公开端点），鉴权用所选账号的钥匙。
    expect(seen.urls).toEqual(['https://opencode.ai/inference/go/v1/models'])
    expect(seen.authorization).toBe('Bearer key-main')
  })

  it('目录不带类型字段：仍按 /jev/i 收窄（旧口径不回退）', async () => {
    respond({ object: 'list', data: [{ id: 'gpt-4o' }, { id: 'jev-1.13' }] })
    const list = await readProviderModels(
      hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS }),
      'dsh-opencode-go',
    )
    expect(list).toEqual({ models: ['jev-1.13'], filtered: true, error: undefined })
  })

  it('chat 协议：整表下发，与从前一致', async () => {
    respond(GO_MODEL_LIST)
    const list = await readProviderModels(
      hostWithOpenCodeGo({ go: goConfig(), keys: GO_KEYS }),
      'dsh-opencode-go',
      'chat',
    )
    expect(list.filtered).toBe(false)
    expect(list.models).toHaveLength(GO_MODEL_LIST.data.length)
    expect(list.models).toContain('deepseek-v4.1-flash')
  })

  it('插件已关闭：原因返回，不碰网络', async () => {
    const seen = respond(GO_MODEL_LIST)
    const list = await readProviderModels(
      hostWithOpenCodeGo({ go: goConfig({ enabled: false }), keys: GO_KEYS }),
      'dsh-opencode-go',
    )
    expect(list.models).toEqual([])
    expect(list.error).toContain('dsh-opencode-go')
    expect(seen.urls).toEqual([])
  })
})
