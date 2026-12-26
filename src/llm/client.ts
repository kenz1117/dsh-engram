/**
 * 辅助 LLM 调用客户端：封装 ctx.llm.stream + BlockAssembler，路由从会话日志解析。
 * 遵守 model-visible ⟺ logged：每次辅助调用的完整请求由调用方 append 到会话日志。
 * @module @kenz1117/dsh-engram/llm/client
 */

import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type {
  FinishReason,
  GenerateOptions,
  LlmResolvedModelInfo,
  Message,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { EngramError } from '../types.ts'
import { message } from '../i18n/messages.ts'

/** 一次辅助调用的模型路由。 */
export interface LlmRoute {
  readonly provider: string
  readonly model: string
}

/** 摄取/蒸馏可读的事件最小形状（会话日志事件的运行时窄化视图）。 */
export interface SessionEventLike {
  readonly type: string
  readonly data: unknown
  readonly time?: number
  readonly seq?: number
}

/** 从会话事件流解析当前模型路由。
 *
 * `model/selection` 是尚未被新的 `request/header` 消费的后续选择，因此从后往前扫描时
 * 它自然优先于旧 header。若后面已经出现新的 header，header 会先被命中，表示该选择已经
 * 真正用于请求。旧日志没有 selection 事件时仍保持原来的 header 语义。
 */
export function routeFromEvents(events: readonly SessionEventLike[]): LlmRoute | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    const config = event?.type === 'request/header'
      ? (event.data as { header?: { config?: { provider?: unknown; model?: unknown } } } | null)?.header?.config
      : event?.type === 'model/selection'
        ? event.data as { provider?: unknown; model?: unknown } | null
        : undefined
    if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
      const provider = config.provider.trim()
      const model = config.model.trim()
      if (provider !== '' && model !== '') return { provider, model }
    }
  }
  return undefined
}

/** 从模型输出提取 JSON 数组：剥 Markdown 代码栅栏后解析；无有效数组返回 undefined。 */
export function parseJsonArray(text: string): unknown[] | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const candidate = (fenced?.[1] ?? text).trim()
  const start = candidate.indexOf('[')
  const end = candidate.lastIndexOf(']')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** 终止原因转错误（session-title-llm 同款语义）。 */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'stop':
      return undefined
    case 'error':
      // 与适配器直接抛出的 LlmError 保持一致，保留 HTTP 状态和原始错误码（#84）。
      return Object.assign(new Error(finish.failure.message), { code: finish.failure.code, failure: finish.failure })
    case 'aborted':
      return Object.assign(new Error(finish.failure.message), { name: 'AbortError', code: finish.failure.code })
    case 'max-tokens': {
      // code 打上可判别标记：摄取端按 code 识别「输出超预算」并触发切块重试（#42 附带报告）。
      const error = new Error(message('llm.finishMaxTokens')) as Error & { code?: string }
      error.code = 'LLM_MAX_TOKENS'
      return error
    }
    case 'tool-calls':
      return new Error(message('llm.finishUnexpectedToolCalls'))
    default:
      return new Error(message('llm.finishUnsupported', { kind: String((finish as { kind?: unknown }).kind) }))
  }
}

/**
 * 判别 max-tokens 终止错误（finishError 打上 LLM_MAX_TOKENS code）。摄取分片重试与
 * 信念巩固分片重试共用（#42 附带 / #45）。
 */
export function isMaxTokensError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'LLM_MAX_TOKENS'
}

/**
 * 判别「调用被取消」错误（#81）：窗口关闭 / 请求中止 / 卸载取消都会让辅助调用以
 * finish.kind === 'aborted' 结束（finishError 原样带出 failure.code，实测为 'ABORTED'），
 * 或由适配器直接抛 AbortError / ABORT_ERR。取消是正常收尾，不是摄取或巩固失败：
 * 调用方据此静默跳过（不落失败行、不打失败告警、不计入熔断/告警）。
 * 注意不包含 TimeoutError——超时是真实失败，仍要告警与重试。
 */
export function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; name?: unknown }
  return candidate.code === 'ABORTED' || candidate.code === 'ABORT_ERR' || candidate.name === 'AbortError'
}

/** 表示「目标模型不存在」的确定性错误码集合（统一大写比较，覆盖 model_not_found / MODEL_NOT_FOUND / UNKNOWN_MODEL）。 */
const MODEL_NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  'MODEL_NOT_FOUND',
  'UNKNOWN_MODEL',
])

/** 摄取重试和失败审计共用错误码。嵌套的 code 不应覆盖宿主明确报告的限流、超时等错误。 */
export function llmErrorCode(error: unknown): string | undefined {
  const err = error as { code?: unknown; failure?: { code?: unknown } } | null
  if (typeof err?.code === 'string' && err.code !== '') return err.code
  const code = err?.failure?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** pi-ai 将提供商的错误对象序列化为「404: {…}」。仅解码宿主确认的 404，忽略自由文本。 */
function isPiAiModelNotFound(failure: { status?: unknown; message?: unknown } | undefined): boolean {
  const prefix = '404: '
  if (failure?.status !== 404 || typeof failure.message !== 'string' || !failure.message.startsWith(prefix)) return false
  try {
    const body: unknown = JSON.parse(failure.message.slice(prefix.length))
    if (body === null || typeof body !== 'object') return false
    return ('code' in body && body.code === 'model_not_found') || ('type' in body && body.type === 'model_not_found')
  } catch {
    return false
  }
}

/**
 * 判别「目标模型不存在」的确定性错误（#84）：模型已改名或下线时，用同一日志路由重放
 * 只会反复报相同错误，持续空烧后端。按结构化错误码识别（adapter 抛 LlmError 的 code /
 * failure.code，或 finishError 挂出的 failure.code），不匹配自由文本消息。
 * 注意不包含 NO_ADAPTER（provider 未注册可能是启动期瞬时状态）或限流/超时/取消。
 */
export function isModelNotFoundError(error: unknown): boolean {
  if (isAbortError(error)) return false
  const code = llmErrorCode(error)
  if (code === undefined) return false
  if (MODEL_NOT_FOUND_CODES.has(code.toUpperCase())) return true
  if (code !== 'INVALID_REQUEST' && code !== 'PI_AI_ERROR') return false
  const candidate = error as { failure?: { status?: unknown; message?: unknown } }
  return isPiAiModelNotFound(candidate.failure)
}

/** 一次辅助调用的收尾信息：终止原因与 token 用量（用量缺失时省略对应字段）。 */
export interface StreamCallInfo {
  readonly finish: string
  readonly outputTokens?: number
  readonly reasoningTokens?: number
}

/** 「模型是否支持关闭思考」的按上下文缓存：ctx → 路由 key → in-flight/已决查询。 */
const noReasoningCache = new WeakMap<Context, Map<string, Promise<boolean>>>()

/** 路由缓存 key：provider 与 model 以 \0 分隔，避免拼接歧义。 */
function noReasoningCacheKey(route: LlmRoute): string {
  return `${route.provider}\u0000${route.model}`
}

/**
 * 查询模型是否声明支持关闭思考（resolveModelInfo 的 reasoning.efforts 含 id 'off'）。
 * 摄取提取依赖它省下思考 token——思考 token 计入 maxTokens，思考多了答案就被饿死（#75）。
 * 成功的结论按 ctx + provider/model 缓存（Promise 级，重复调用只 resolve 一次）；
 * 解析被拒绝（如 provider 尚未注册的瞬时状态）不落缓存，下一个调用重新解析；
 * 方法缺失或拒绝时本次按不支持处理，调用方自然走默认档位。
 * @param ctx - 提供 llm 服务的上下文。
 * @param route - 模型路由。
 * @returns 是否可安全传入 reasoningEffort: 'off'。
 */
export function supportsNoReasoning(ctx: Context, route: LlmRoute): Promise<boolean> {
  let perCtx = noReasoningCache.get(ctx)
  if (perCtx === undefined) {
    perCtx = new Map()
    noReasoningCache.set(ctx, perCtx)
  }
  const cacheMap = perCtx
  const key = noReasoningCacheKey(route)
  let pending = cacheMap.get(key)
  if (pending === undefined) {
    pending = (async () => {
      // 运行时防窄：宿主类型可旧可缺，方法缺失/非函数按不支持处理（结构性缺失，可缓存 false）。
      const llm = ctx.llm as { resolveModelInfo?: (provider: string, model: string) => Promise<LlmResolvedModelInfo> } | undefined
      if (typeof llm?.resolveModelInfo !== 'function') return false
      const info = await llm.resolveModelInfo(route.provider, route.model)
      return info?.reasoning?.efforts.some(effort => effort.id === ('off' as ReasoningEffortId)) ?? false
    })()
    // 只缓存成功的解析结论：拒绝（provider 未注册等瞬时状态）立即出缓存，重试才有机会翻案；
    // 否则一次失败把路由钉死在「不支持关思考」直到重启（#75）。catch 挂钩同时压掉
    // 未处理 rejection；本次调用方拿到的是 catch(() => false) 的兜底结果。
    void pending.catch(() => {
      if (cacheMap.get(key) === pending) cacheMap.delete(key)
    })
    cacheMap.set(key, pending)
  }
  return pending.catch(() => false)
}

/** 丢弃某路由的「关闭思考」缓存（当缓存结论被运行时证据推翻时，#75 的降级重试依赖它）。 */
function dropNoReasoningCache(ctx: Context, route: LlmRoute): void {
  noReasoningCache.get(ctx)?.delete(noReasoningCacheKey(route))
}

/**
 * 判别「推理档位不受支持」错误：adapter 直接抛 LlmError（带 code），或经 finish.failure
 * 上报（带 failure.code）。两条路都要认出来（#75 的降级重试）。
 */
function isUnsupportedEffortError(error: unknown): boolean {
  const err = error as { code?: unknown; failure?: { code?: unknown } } | null
  return err?.code === 'UNSUPPORTED_REASONING_EFFORT' || err?.failure?.code === 'UNSUPPORTED_REASONING_EFFORT'
}

/** 把一次尝试的收尾信息交给调用方；回调异常吞掉，可观测性失败不得改变调用结果（#75）。 */
function notifyCallInfo(onCallInfo: ((info: StreamCallInfo) => void) | undefined, assembler: BlockAssembler): void {
  if (onCallInfo === undefined) return
  const usage = assembler.usage
  const info: StreamCallInfo = {
    finish: assembler.finish.kind,
    ...(usage !== undefined ? { outputTokens: usage.outputTokens, reasoningTokens: usage.reasoningTokens } : {}),
  }
  try {
    onCallInfo(info)
  } catch {
    // 静默：回调属于旁路遥测。
  }
}

/**
 * 一次辅助 LLM 调用：流式收集文本输出。
 * @param ctx - 提供 llm 服务的上下文。
 * @param params.route - 模型路由（来自日志解析或显式配置）。
 * @param params.system - 系统指令。
 * @param params.userText - 用户侧 JSON 框定输入。
 * @param params.sessionId - 归属会话 id 字符串（调用方来自 agent.session.id，内部转 branded）。
 * @param params.maxTokens - 输出上限。
 * @param params.purpose - 用途标记（宿主 purpose 枚举未开放第三方注册，运行时经 cast 传入，
 *   token-meter 归因由 sessionId/provider/model 承载）。
 * @param params.signal - 取消信号。
 * @param params.onCallInfo - 每次流尝试结束后的旁路回调（成功/失败路径都会触发，含终止原因与
 *   token 用量；回调异常不影响主流程）。
 * @returns 模型输出全文。
 */
export async function streamText(
  ctx: Context,
  params: {
    route: LlmRoute
    system: string
    userText: string
    sessionId: string
    maxTokens: number
    purpose: string
    signal: AbortSignal
    onCallInfo?: (info: StreamCallInfo) => void
  },
): Promise<string> {
  // 与注入端同工厂构造：v4 producer-owned 前缀 kind（不带退役的 plugin 字段）。
  const messages: Message[] = [createUserMessage({
    content: [{ type: 'text', text: params.userText }],
    source: { kind: 'plugin:dsh-engram' },
  })]
  const options: GenerateOptions = {
    provider: params.route.provider,
    model: params.route.model,
    messages,
    system: params.system,
    maxTokens: params.maxTokens,
    sessionId: params.sessionId as never as NonNullable<GenerateOptions['sessionId']>,
    purpose: params.purpose as NonNullable<GenerateOptions['purpose']>,
    signal: params.signal,
  }
  // 模型声明支持关闭思考时显式传 'off'：不传则宿主 adapter 默认 high 档，思考 token
  // 挤占 maxTokens，摄取答案被饿死后整轮静默失败（#75）。
  const useNoReasoning = await supportsNoReasoning(ctx, params.route)
  if (useNoReasoning) options.reasoningEffort = 'off' as ReasoningEffortId

  // 单次尝试：流式收集，结束后先交旁路回调（成功与失败路径都恰好一次），再返回中间结果。
  const runStream = async (opts: GenerateOptions): Promise<{ text: string; finish: FinishReason }> => {
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of ctx.llm.stream(opts)) {
        assembler.push(chunk)
      }
    } catch (error) {
      notifyCallInfo(params.onCallInfo, assembler)
      throw error
    }
    notifyCallInfo(params.onCallInfo, assembler)
    const text = assembler.blocks()
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')
    return { text, finish: assembler.finish }
  }

  // 终态判定：max-tokens 附带未说完的部分文本（A-17），空文本按既有语义报 LLM_EMPTY_OUTPUT。
  const finalize = ({ text, finish }: { text: string; finish: FinishReason }): string => {
    const terminalError = finishError(finish)
    if (terminalError !== undefined) {
      // Русская доработка (A-17): исход `max-tokens` — не приговор. У вызывающего есть шанс
      // спасти целые записи из начала ответа, поэтому отдаём ему недосказанное вместе с
      // ошибкой. Для остальных вызывающих ничего не меняется — ошибка по-прежнему бросается.
      if (finish.kind === 'max-tokens') {
        (terminalError as Error & { partialText?: string }).partialText = text
      }
      throw terminalError
    }
    if (text.trim() === '') throw new EngramError('LLM_EMPTY_OUTPUT', message('llm.emptyOutput'))
    return text
  }

  const runAndFinalize = async (opts: GenerateOptions): Promise<string> => finalize(await runStream(opts))

  try {
    return await runAndFinalize(options)
  } catch (error) {
    // 缓存说支持、运行时却拒收（UNSUPPORTED_REASONING_EFFORT）：证据推翻缓存，丢弃缓存项，
    // 不带 reasoningEffort 重试一次——宁可慢一次，不可整轮静默失败（#75）。
    if (!useNoReasoning || !isUnsupportedEffortError(error)) throw error
    dropNoReasoningCache(ctx, params.route)
    const fallback: GenerateOptions = { ...options }
    delete fallback.reasoningEffort
    return runAndFinalize(fallback)
  }
}
