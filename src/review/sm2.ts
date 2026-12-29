/**
 * SM-2 简版间隔重复调度：SuperMemo 2 算法的最小实现。
 * 通过（grade ≥ 3）间隔按 1 → 6 → round(prev × ease) 推进；失败（< 3）重置为 1 天、
 * 连续通过次数清零；ease 带 [1.3, 3.0] 防恶性收缩与无界漂移；间隔与到期时间受上限钳制
 * （issue #102：几何增长无上限会让 nextReviewAt 溢出 SQLite 安全整数）。纯函数，无副作用，便于单测。
 * @module @kenz1117/dsh-engram/review/sm2
 */

import type { ReviewGrade, ReviewSchedule } from '../types.ts'

/** ease 系数下限（SM-2 标准值）：低于此值记忆会陷入过密复习。 */
export const MIN_EASE = 1.3
/** ease 系数上限（本简化实现的工程钳制）：ease > 3 意味着每轮间隔三倍增长，超出 SM-2 有意义区间；原版 SM-2 无上限，此处有界化状态空间（issue #102）。 */
export const MAX_EASE_FACTOR = 3.0
/** 初始 ease 系数（SM-2 标准值）。 */
export const INITIAL_EASE = 2.5
/** 首次通过的间隔（天）。 */
export const FIRST_INTERVAL_DAYS = 1
/** 第二次通过的间隔（天）。 */
export const SECOND_INTERVAL_DAYS = 6
/** 间隔上限（天，≈100 年）：几何增长在此饱和；世纪级间隔等价「永久排期、永不到期」（issue #102）。 */
export const MAX_INTERVAL_DAYS = 36_500
/** 到期时间硬顶（epoch 毫秒）：JS Date 上界 8.64e15（公元 275760 年）——≤ MAX_SAFE_INTEGER，保证任何入参下 nextReviewAt 同时是 SQLite 可绑定的安全整数与 Date 有效值（toISOString 不抛；审计 R6-F2 加固，issue #102）。 */
export const MAX_REVIEW_AT_MS = 8_640_000_000_000_000
const DAY_MS = 86_400_000

/** 到期时间统一出口：now + days·DAY_MS，硬顶 MAX_REVIEW_AT_MS——三处出口共用，杜绝单分支漏钳。 */
function safeReviewAt(now: number, days: number): number {
  return Math.min(now + days * DAY_MS, MAX_REVIEW_AT_MS)
}

/** ease 更新后的夹逼：先钳入 [MIN_EASE, MAX_EASE_FACTOR]，再保留两位小数（与既有精度口径一致）。 */
function clampEase(ease: number): number {
  return Math.round(Math.min(MAX_EASE_FACTOR, Math.max(MIN_EASE, ease)) * 100) / 100
}

/** 一条从未排期记忆的初始调度：明天到期，ease/间隔/reps 从零起。 */
export function initialSchedule(now: number): ReviewSchedule {
  return { nextReviewAt: safeReviewAt(now, FIRST_INTERVAL_DAYS), easeFactor: INITIAL_EASE, intervalDays: 0, reps: 0 }
}

/**
 * 按回忆质量推进调度。
 * @param grade - 回忆质量 0-5（0/1 完全遗忘，2 模糊错误，3 勉强，4 正确有迟疑，5 完美）。
 * @param state - 当前调度状态。
 * @param now - 答题时刻（epoch 毫秒）。
 * @returns 新调度状态（不修改入参）。
 */
export function nextSchedule(grade: ReviewGrade, state: ReviewSchedule, now: number): ReviewSchedule {
  if (grade < 3) {
    // 失败：回到 1 天后重练，ease 照罚（SM-2 原版语义），reps 清零。
    return {
      nextReviewAt: safeReviewAt(now, FIRST_INTERVAL_DAYS),
      easeFactor: clampEase(state.easeFactor + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02))),
      intervalDays: FIRST_INTERVAL_DAYS,
      reps: 0,
    }
  }
  const reps = state.reps + 1
  // 间隔几何增长但在 MAX_INTERVAL_DAYS 饱和；遗留巨大态（修复前写入）下次回报即收敛到上限，无需迁移。
  const intervalDays = reps === 1
    ? FIRST_INTERVAL_DAYS
    : reps === 2
      ? SECOND_INTERVAL_DAYS
      : Math.min(MAX_INTERVAL_DAYS, Math.max(1, Math.round(state.intervalDays * state.easeFactor)))
  const ease = clampEase(state.easeFactor + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02)))
  return {
    nextReviewAt: safeReviewAt(now, intervalDays),
    easeFactor: ease,
    intervalDays,
    reps,
  }
}

/** 到期判定：nextReviewAt ≤ now 且已排期。 */
export function isDue(schedule: ReviewSchedule, now: number): boolean {
  return schedule.nextReviewAt !== null && schedule.nextReviewAt <= now
}
