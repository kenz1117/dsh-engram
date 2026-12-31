import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { isAbortError, isModelNotFoundError, routeFromEvents, streamText } from '../src/llm/client.ts'
import type { StreamCallInfo } from '../src/llm/client.ts'
import { EngramError } from '../src/types.ts'

/** 成功流的块序列：文本 + 用量 + 正常收尾（形状对齐 dsh-llm 的 StreamChunk）。 */
const okChunks = (text: string): readonly StreamChunk[] => [
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 5 } },
  { type: 'finish', reason: { kind: 'stop' } },
]

/** 打上 code 的普通错误（LlmError 的测试替身形状）。 */
const codedError = (code: string): Error => {
  const error = new Error(`llm failure: ${code}`)
  ;(error as Error & { code?: string }).code = code
  return error
}

interface FakeCtxParams {
  /** resolveModelInfo 替身；键省略 = 方法缺失（旧宿主）。 */
  resolve?: (provider: string, model: string) => Promise<unknown>
  /** 每次流尝试的参数捕获（浅拷贝）。 */
  onStream?: (opts: GenerateOptions, attempt: number) => void
  /** 每次流尝试产出的块；抛错 = 流中断。 */
  chunks?: (opts: GenerateOptions, attempt: number) => readonly StreamChunk[]
}

/** 组装带假 llm 服务的 ctx：stream 是逐块产出的异步生成器。 */
function makeCtx(params: FakeCtxParams): Context {
  let attempt = 0
  const llm = {
    resolveModelInfo: params.resolve,
    stream: (opts: GenerateOptions) => (async function* () {
      attempt += 1
      params.onStream?.({ ...opts }, attempt)
      for (const chunk of params.chunks?.({ ...opts }, attempt) ?? okChunks('result')) yield chunk
    })(),
  }
  return { llm } as unknown as Context
}

const baseParams = (overrides?: Partial<Parameters<typeof streamText>[1]>) => ({
  route: { provider: 'deepseek', model: 'deepseek-v4' },
  system: 'sys',
  userText: 'user',
  sessionId: 'sess-llm-1',
  maxTokens: 1000,
  purpose: 'engram-ingest',
  signal: new AbortController().signal,
  ...overrides,
})

describe('streamText · reasoning off（issue #75）', () => {
  it('模型声明 off 档时请求带 reasoningEffort off', async () => {
    const seen: GenerateOptions[] = []
    const ctx = makeCtx({
      resolve: async () => ({ reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }] } }),
      onStream: opts => seen.push(opts),
    })
    const text = await streamText(ctx, baseParams())
    expect(text).toBe('result')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.reasoningEffort).toBe('off')
  })

  it('reasoning 元数据缺省时不开 off', async () => {
    const seen: GenerateOptions[] = []
    const ctx = makeCtx({ resolve: async () => ({ context: { remaining: 1 } }), onStream: opts => seen.push(opts) })
    await streamText(ctx, baseParams())
    expect(seen[0]!.reasoningEffort).toBeUndefined()
  })

  it('efforts 不含 off 时不开 off', async () => {
    const seen: GenerateOptions[] = []
    const ctx = makeCtx({ resolve: async () => ({ reasoning: { efforts: [{ id: 'high', name: 'High' }] } }), onStream: opts => seen.push(opts) })
    await streamText(ctx, baseParams())
    expect(seen[0]!.reasoningEffort).toBeUndefined()
  })

  it('resolveModelInfo 拒绝时不开 off（本次），且不缓存拒绝结果', async () => {
    const seen: GenerateOptions[] = []
    let resolveCalls = 0
    const ctx = makeCtx({
      resolve: async () => {
        resolveCalls += 1
        if (resolveCalls === 1) throw new Error('provider not registered yet')
        return { reasoning: { efforts: [{ id: 'off', name: 'Off' }] } }
      },
      onStream: opts => seen.push(opts),
    })
    await streamText(ctx, baseParams())
    expect(seen[0]!.reasoningEffort).toBeUndefined()
    // 拒绝不落缓存：第二次调用重新解析成功后带上 off（协调者补充用例）。
    await streamText(ctx, baseParams())
    expect(seen[1]!.reasoningEffort).toBe('off')
    expect(resolveCalls).toBe(2)
  })

  it('resolveModelInfo 缺失（旧宿主）时不开 off 且不崩', async () => {
    const seen: GenerateOptions[] = []
    const ctx = makeCtx({ onStream: opts => seen.push(opts) })
    const text = await streamText(ctx, baseParams())
    expect(text).toBe('result')
    expect(seen[0]!.reasoningEffort).toBeUndefined()
  })

  it('同一 ctx + 路由只解析一次（Promise 级缓存）', async () => {
    let resolveCalls = 0
    const ctx = makeCtx({
      resolve: async () => {
        resolveCalls += 1
        return { reasoning: { efforts: [{ id: 'off', name: 'Off' }] } }
      },
    })
    await streamText(ctx, baseParams())
    await streamText(ctx, baseParams())
    await streamText(ctx, baseParams())
    expect(resolveCalls).toBe(1)
  })

  it('运行时拒收 UNSUPPORTED_REASONING_EFFORT：去缓存、去掉档位重试一次', async () => {
    const seen: GenerateOptions[] = []
    let resolveCalls = 0
    const ctx = makeCtx({
      resolve: async () => {
        resolveCalls += 1
        return { reasoning: { efforts: [{ id: 'off', name: 'Off' }] } }
      },
      onStream: opts => seen.push(opts),
      chunks: (opts) => {
        if (opts.reasoningEffort === 'off') throw codedError('UNSUPPORTED_REASONING_EFFORT')
        return okChunks('fallback')
      },
    })
    const text = await streamText(ctx, baseParams())
    expect(text).toBe('fallback')
    expect(seen).toHaveLength(2)
    expect(seen[0]!.reasoningEffort).toBe('off')
    expect(seen[1]!.reasoningEffort).toBeUndefined()
    // 缓存项已随运行时证据丢弃：下一次调用重新解析（而不是信旧缓存直接带 off）。
    await streamText(ctx, baseParams())
    expect(resolveCalls).toBe(2)
  })

  it('其他错误不触发重试（只尝试一次）', async () => {
    const seen: GenerateOptions[] = []
    const ctx = makeCtx({
      resolve: async () => ({ reasoning: { efforts: [{ id: 'off', name: 'Off' }] } }),
      onStream: opts => seen.push(opts),
      chunks: () => { throw codedError('PROVIDER_UNAVAILABLE') },
    })
    await expect(streamText(ctx, baseParams())).rejects.toThrow('PROVIDER_UNAVAILABLE')
    expect(seen).toHaveLength(1)
  })
})

describe('streamText · 终态语义', () => {
  it('空文本抛 EngramError LLM_EMPTY_OUTPUT', async () => {
    const ctx = makeCtx({ resolve: async () => ({}) , chunks: () => [{ type: 'finish', reason: { kind: 'stop' } }] })
    const error = await streamText(ctx, baseParams()).then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(EngramError)
    expect((error as EngramError).code).toBe('LLM_EMPTY_OUTPUT')
  })

  it('max-tokens 终态：错误带 LLM_MAX_TOKENS code 与 partialText', async () => {
    const ctx = makeCtx({
      resolve: async () => ({}),
      chunks: () => [
        { type: 'text-delta', index: 0, text: '说到一半的' },
        { type: 'text-delta', index: 1, text: '完整记录' },
        { type: 'finish', reason: { kind: 'max-tokens' } },
      ],
    })
    const error = await streamText(ctx, baseParams()).then(() => undefined, (e: unknown) => e)
    expect((error as Error & { code?: string }).code).toBe('LLM_MAX_TOKENS')
    expect((error as Error & { partialText?: string }).partialText).toBe('说到一半的完整记录')
  })

  it('error 终态：failure.code 上抛为 error.code', async () => {
    const ctx = makeCtx({
      resolve: async () => ({}),
      chunks: () => [{ type: 'finish', reason: { kind: 'error', failure: { code: 'ROUTE_GONE', message: 'route gone' } } }],
    })
    const error = await streamText(ctx, baseParams()).then(() => undefined, (e: unknown) => e)
    expect((error as Error & { code?: string }).code).toBe('ROUTE_GONE')
    expect((error as Error).message).toBe('route gone')
  })

  it('error 终态带 model_not_found 码：上抛后可被 isModelNotFoundError 识别（#84）', async () => {
    const ctx = makeCtx({
      resolve: async () => ({}),
      chunks: () => [{ type: 'finish', reason: { kind: 'error', failure: { code: 'model_not_found', message: 'model stale-id not found' } } }],
    })
    const error = await streamText(ctx, baseParams()).then(() => undefined, (e: unknown) => e)
    expect((error as Error & { code?: string }).code).toBe('model_not_found')
    expect(isModelNotFoundError(error)).toBe(true)
  })

  it('aborted 终态优先于底层模型错误，调用方能识别为取消（#81/#84）', async () => {
    const failure = { code: 'MODEL_NOT_FOUND', message: 'cancelled' }
    const ctx = makeCtx({ chunks: () => [{ type: 'finish', reason: { kind: 'aborted', failure } }] })
    const error = await streamText(ctx, baseParams()).then(() => undefined, (e: unknown) => e)
    expect(isAbortError(error)).toBe(true)
    expect(isModelNotFoundError(error)).toBe(false)
  })

  it.each([
    ['INVALID_REQUEST', 404, '404: {"type":"invalid_request_error","code":"model_not_found"}', true],
    ['PI_AI_ERROR', 404, '404: {"code":404,"type":"model_not_found"}', true],
    ['INVALID_REQUEST', 404, '404: {"code":"not_found","message":"model_not_found"}', false],
    ['PI_AI_ERROR', 404, '404: model_not_found', false],
    ['PI_AI_ERROR', 404, '404: {"code":"model_not_found"', false],
    ['PI_AI_ERROR', undefined, '404: {"code":"model_not_found"}', false],
    ['INVALID_REQUEST', 503, '404: {"code":"model_not_found"}', false],
    ['RATE_LIMIT', 429, '404: {"code":"model_not_found"}', false],
    ['NO_ADAPTER', 404, '404: {"code":"model_not_found"}', false],
  ] as const)('pi-ai 包装错误 %s / %s 只认明确的模型缺失响应（#84）：%s', async (code, status, message, missing) => {
    const failure = { code, message, ...(status === undefined ? {} : { status }) }
    const ctx = makeCtx({ chunks: () => [{ type: 'finish', reason: { kind: 'error', failure } }] })
    const error = await streamText(ctx, baseParams()).then(() => undefined, (e: unknown) => e)
    expect(error).toMatchObject({ code, message })
    expect(isModelNotFoundError(error)).toBe(missing)
  })
})

describe('isModelNotFoundError（issue #84）', () => {
  it('按结构化错误码识别 model_not_found / MODEL_NOT_FOUND / UNKNOWN_MODEL（含 failure.code）', () => {
    expect(isModelNotFoundError(codedError('model_not_found'))).toBe(true)
    expect(isModelNotFoundError(codedError('MODEL_NOT_FOUND'))).toBe(true)
    expect(isModelNotFoundError(codedError('UNKNOWN_MODEL'))).toBe(true)
    expect(isModelNotFoundError(Object.assign(new Error('missing'), { failure: { code: 'model_not_found' } }))).toBe(true)
    expect(isModelNotFoundError(Object.assign(new Error('missing'), { failure: { code: 'UNKNOWN_MODEL' } }))).toBe(true)
  })

  it('不按自由文本消息匹配，且不把瞬态或无关错误码误判为模型不存在', () => {
    expect(isModelNotFoundError(new Error('model_not_found: old-model'))).toBe(false)
    expect(isModelNotFoundError(codedError('RATE_LIMIT'))).toBe(false)
    expect(isModelNotFoundError({ code: 'RATE_LIMIT', failure: { code: 'model_not_found' } })).toBe(false)
    expect(isModelNotFoundError(codedError('TIMEOUT'))).toBe(false)
    expect(isModelNotFoundError(codedError('ABORTED'))).toBe(false)
    expect(isModelNotFoundError(codedError('NO_ADAPTER'))).toBe(false)
    expect(isModelNotFoundError(codedError('SERVER'))).toBe(false)
    expect(isModelNotFoundError(codedError('EMPTY_RESPONSE'))).toBe(false)
    expect(isModelNotFoundError(null)).toBe(false)
    expect(isModelNotFoundError('model_not_found')).toBe(false)
  })
})

describe('streamText · onCallInfo（issue #75 可观测性）', () => {
  it('成功路径恰好一次：finish 与 token 用量', async () => {
    const infos: StreamCallInfo[] = []
    const ctx = makeCtx({ resolve: async () => ({}) })
    const text = await streamText(ctx, baseParams({ onCallInfo: info => infos.push(info) }))
    expect(text).toBe('result')
    expect(infos).toEqual([{ finish: 'stop', outputTokens: 20, reasoningTokens: 5 }])
  })

  it('failure 终态路径也触发一次', async () => {
    const infos: StreamCallInfo[] = []
    const ctx = makeCtx({
      resolve: async () => ({}),
      chunks: () => [{ type: 'finish', reason: { kind: 'error', failure: { code: 'ROUTE_GONE', message: 'route gone' } } }],
    })
    await expect(streamText(ctx, baseParams({ onCallInfo: info => infos.push(info) }))).rejects.toThrow('route gone')
    expect(infos).toEqual([{ finish: 'error' }])
  })

  it('流中断（无 finish 块）也触发，finish 用 assembler 缺省 stop', async () => {
    const infos: StreamCallInfo[] = []
    const ctx = makeCtx({
      resolve: async () => ({}),
      chunks: () => [{ type: 'text-delta', index: 0, text: '半截' }, ...(() => { throw codedError('SOCKET_RESET') })()],
    })
    await expect(streamText(ctx, baseParams({ onCallInfo: info => infos.push(info) }))).rejects.toThrow('SOCKET_RESET')
    expect(infos).toEqual([{ finish: 'stop' }])
  })

  it('降级重试是两次尝试、两次回调', async () => {
    const infos: StreamCallInfo[] = []
    const ctx = makeCtx({
      resolve: async () => ({ reasoning: { efforts: [{ id: 'off', name: 'Off' }] } }),
      chunks: (opts) => {
        if (opts.reasoningEffort === 'off') throw codedError('UNSUPPORTED_REASONING_EFFORT')
        return okChunks('fallback')
      },
    })
    const text = await streamText(ctx, baseParams({ onCallInfo: info => infos.push(info) }))
    expect(text).toBe('fallback')
    expect(infos).toHaveLength(2)
    expect(infos[1]).toEqual({ finish: 'stop', outputTokens: 20, reasoningTokens: 5 })
  })

  it('回调抛错不影响主流程', async () => {
    const ctx = makeCtx({ resolve: async () => ({}) })
    const text = await streamText(ctx, baseParams({
      onCallInfo: () => { throw new Error('telemetry down') },
    }))
    expect(text).toBe('result')
  })

  it('无 usage 块时省略 token 字段', async () => {
    const infos: StreamCallInfo[] = []
    const ctx = makeCtx({
      resolve: async () => ({}),
      chunks: () => [{ type: 'text-delta', index: 0, text: 'result' }, { type: 'finish', reason: { kind: 'stop' } }],
    })
    await streamText(ctx, baseParams({ onCallInfo: info => infos.push(info) }))
    expect(infos).toHaveLength(1)
    expect(infos[0]).toEqual({ finish: 'stop' })
    expect('outputTokens' in infos[0]!).toBe(false)
  })
})

describe('routeFromEvents · live model selection（issue #84）', () => {
  it('后置 model/selection 优先于旧 request/header', () => {
    const route = routeFromEvents([
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'old-model' } } } },
      { type: 'model/selection', data: { provider: 'deepseek', model: 'new-model' } },
      { type: 'user/message', data: {} },
    ])
    expect(route).toEqual({ provider: 'deepseek', model: 'new-model' })
  })

  it('新的 request/header 消费后置 selection 后，以 header 为当前路由', () => {
    const route = routeFromEvents([
      { type: 'model/selection', data: { provider: 'deepseek', model: 'selected-model' } },
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'used-model' } } } },
    ])
    expect(route).toEqual({ provider: 'deepseek', model: 'used-model' })
  })

  it('没有 selection 事件时保持旧日志兼容行为', () => {
    const route = routeFromEvents([
      { type: 'request/header', data: { header: { config: { provider: 'zai', model: 'glm-old' } } } },
      { type: 'request/header', data: { header: { config: { provider: 'zai', model: 'glm-latest' } } } },
    ])
    expect(route).toEqual({ provider: 'zai', model: 'glm-latest' })
  })

  it('仅有 model/selection 或后置畸形 selection 退回先前的有效 request/header', () => {
    expect(routeFromEvents([
      { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-v4' } },
    ])).toEqual({ provider: 'deepseek', model: 'deepseek-v4' })

    expect(routeFromEvents([
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-v3' } } } },
      { type: 'model/selection', data: { provider: '   ', model: 'broken' } },
    ])).toEqual({ provider: 'deepseek', model: 'deepseek-v3' })

    expect(routeFromEvents([
      { type: 'model/selection', data: { provider: ' deepseek ', model: ' deepseek-v4 ' } },
    ])).toEqual({ provider: 'deepseek', model: 'deepseek-v4' })
  })
})
