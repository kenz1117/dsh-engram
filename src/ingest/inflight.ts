/**
 * 在飞摄取作业登记簿（issue #70）。
 *
 * 末轮摄取（session/disposed）、pending 重放与上一轮自动摄取都是 fire-and-forget：
 * 宿主不等待 session/disposed 观察器（dsh-session 的 invokeContainedSessionObservers
 * 只挂 `.catch`），headless 会话秒退时插件清理器先跑 `closeStores()`，而摄取里的辅助
 * LLM 调用还没回来——库一关，预编译语句全部 finalize，随后写 done 键就抛
 * `statement has been finalized`（ERR_INVALID_STATE）。
 *
 * 现场因此很怪：done 永远写不进去，pending 却写得进去——`ingestFinalTurn` 的
 * `persistPending` 重新 `await deps.openAuditStore()`，而 `closeStores` 已清空缓存，
 * 等于重开一条新连接。于是 pending 永不清空，每个新会话重试一次、再失败一次。
 *
 * 修法：把这些作业登记进本登记簿，卸载时先 `drain`（有界）再关库。
 * @module @kenz1117/dsh-engram/ingest/inflight
 */

/** 在飞作业登记簿。 */
export interface InFlightTracker {
  /**
   * 登记一个作业，返回**原 promise**（调用方照旧 fire-and-forget）。
   *
   * 登记簿内部只留一份吞掉异常的镜像：它只关心「什么时候收尾」，不关心成败——
   * 成败由调用方自己的链路处理（现有三处都已挂 `.catch`）。这样登记簿自己永远不会
   * 产生未处理 rejection。
   */
  track<T>(job: Promise<T>): Promise<T>
  /**
   * 等全部在飞作业收尾；超过 `timeoutMs` 就返回（调用方照旧继续收尾，不被拖死）。
   * @param timeoutMs - 等待上限（毫秒）。
   * @param onTimeout - 超时回调，参数是仍未收尾的作业数。
   */
  drain(timeoutMs: number, onTimeout?: (remaining: number) => void): Promise<void>
  /** 当前在飞作业数（诊断与测试用）。 */
  readonly size: number
}

/** 建一个空登记簿；每个插件实例一个。 */
export function createInFlightTracker(): InFlightTracker {
  const jobs = new Set<Promise<void>>()

  const track = <T>(job: Promise<T>): Promise<T> => {
    // 镜像吞掉异常并自带出册：settle 的同一个回调里就摘掉，drain 下一轮判定看到的
    // 永远是最新集合（不依赖「再等一个微任务」）。
    const mirror: Promise<void> = job.then(
      () => { jobs.delete(mirror) },
      () => { jobs.delete(mirror) },
    )
    jobs.add(mirror)
    return job
  }

  const drain = async (timeoutMs: number, onTimeout?: (remaining: number) => void): Promise<void> => {
    if (jobs.size === 0) return
    const deadline = Date.now() + timeoutMs
    // 循环而不是一轮 allSettled：drain 期间可能又登记新作业（例如重放刚排上）。
    while (jobs.size > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        onTimeout?.(jobs.size)
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled([...jobs]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining)
          // 定时器不该让进程多活一会儿：超时只用于「别等太久」，不用于保活。
          timer.unref()
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  return {
    track,
    drain,
    get size(): number { return jobs.size },
  }
}
