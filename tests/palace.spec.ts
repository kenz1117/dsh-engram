import { describe, expect, it } from 'vitest'
import {
  FIRST_INTERVAL_DAYS, INITIAL_EASE, MAX_EASE_FACTOR, MAX_INTERVAL_DAYS, MAX_REVIEW_AT_MS, MIN_EASE,
  SECOND_INTERVAL_DAYS, initialSchedule, isDue, nextSchedule,
} from '../src/review/sm2.ts'
import { KIND_ROOM_IDS, ROOM_CAPACITY, assignSlot, type RoomOccupancy } from '../src/palace/slots.ts'
import { PLACARD_LOW_THRESHOLD, placardImprovementHint, scorePlacard } from '../src/imagery/score.ts'
import type { ReviewSchedule } from '../src/types.ts'

const DAY = 86_400_000
const NOW = 1_700_000_000_000

/** 构造调度态（缺省从 SM-2 初始态起步）。 */
const state = (patch: Partial<ReviewSchedule> = {}): ReviewSchedule =>
  ({ nextReviewAt: null, easeFactor: INITIAL_EASE, intervalDays: 0, reps: 0, ...patch })

describe('SM-2 间隔重复调度', () => {
  it('初始排期：明天到期，ease 2.5，间隔 0，reps 0', () => {
    const schedule = initialSchedule(NOW)
    expect(schedule.nextReviewAt).toBe(NOW + FIRST_INTERVAL_DAYS * DAY)
    expect(schedule.easeFactor).toBe(INITIAL_EASE)
    expect(schedule.intervalDays).toBe(0)
    expect(schedule.reps).toBe(0)
  })

  it('连续通过：间隔按 1 → 6 → round(prev × ease) 推进', () => {
    const first = nextSchedule(5, state(), NOW)
    expect(first.intervalDays).toBe(FIRST_INTERVAL_DAYS)
    expect(first.reps).toBe(1)
    const second = nextSchedule(5, first, NOW)
    expect(second.intervalDays).toBe(SECOND_INTERVAL_DAYS)
    expect(second.reps).toBe(2)
    // 第三次起按上一间隔 × ease（ease 每轮 5 分 +0.1）。
    const third = nextSchedule(5, second, NOW)
    expect(third.intervalDays).toBe(Math.round(SECOND_INTERVAL_DAYS * second.easeFactor))
    expect(third.reps).toBe(3)
    expect(third.nextReviewAt).toBe(NOW + third.intervalDays * DAY)
  })

  it('失败（grade < 3）重置为 1 天后、reps 清零，ease 照罚并受下限保护', () => {
    const mature = state({ intervalDays: 30, reps: 5, easeFactor: MIN_EASE })
    const reset = nextSchedule(1, mature, NOW)
    expect(reset.intervalDays).toBe(FIRST_INTERVAL_DAYS)
    expect(reset.reps).toBe(0)
    expect(reset.nextReviewAt).toBe(NOW + DAY)
    // ease 已在下限：罚后不得低于 MIN_EASE。
    expect(reset.easeFactor).toBe(MIN_EASE)
  })

  it('ease 更新公式：高分升、低分降，且不低于下限', () => {
    // grade 5：+0.1；grade 3：-0.14；grade 0：-0.8。
    expect(nextSchedule(5, state({ easeFactor: 2.5 }), NOW).easeFactor).toBeCloseTo(2.6, 5)
    expect(nextSchedule(3, state({ easeFactor: 2.5 }), NOW).easeFactor).toBeCloseTo(2.36, 5)
    expect(nextSchedule(0, state({ easeFactor: 2.5 }), NOW).easeFactor).toBeCloseTo(1.7, 5)
    // 起点 1.5 罚 0.8 得 0.7，被下限抬回 1.3。
    expect(nextSchedule(0, state({ easeFactor: 1.5 }), NOW).easeFactor).toBe(MIN_EASE)
    expect(nextSchedule(1, state({ easeFactor: 1.4 }), NOW).easeFactor).toBe(MIN_EASE)
  })

  it('到期判定：未排期永不到期，排期时刻到达即到期', () => {
    expect(isDue(state({ nextReviewAt: null }), NOW)).toBe(false)
    expect(isDue(state({ nextReviewAt: NOW }), NOW)).toBe(true)
    expect(isDue(state({ nextReviewAt: NOW + 1 }), NOW)).toBe(false)
  })
})

describe('SM-2 间隔上限钳制（issue #102 溢出修复）', () => {
  it('U1 issue 复现：连续 30 次完美回报不再溢出，每步满足钳制不变量', () => {
    let s = initialSchedule(NOW)
    for (let i = 0; i < 30; i++) {
      s = nextSchedule(5, s, NOW)
      expect(Number.isSafeInteger(s.nextReviewAt!)).toBe(true)
      expect(s.nextReviewAt!).toBeLessThanOrEqual(MAX_REVIEW_AT_MS)
      expect(s.intervalDays).toBeLessThanOrEqual(MAX_INTERVAL_DAYS)
      expect(s.easeFactor).toBeLessThanOrEqual(MAX_EASE_FACTOR)
    }
  })

  it('U2 钳制边界：30-pass 后 intervalDays 恰为 MAX_INTERVAL_DAYS 且保持', () => {
    let s = initialSchedule(NOW)
    for (let i = 0; i < 30; i++) s = nextSchedule(5, s, NOW)
    expect(s.intervalDays).toBe(MAX_INTERVAL_DAYS)
    expect(nextSchedule(5, s, NOW).intervalDays).toBe(MAX_INTERVAL_DAYS)
  })

  it('U3 golden 序列对照：钳制线以下逐位不变（间隔 1→6→16→45，ease 2.7→2.8→2.9）', () => {
    const p1 = nextSchedule(5, state(), NOW)
    const p2 = nextSchedule(5, p1, NOW)
    const p3 = nextSchedule(5, p2, NOW)
    const p4 = nextSchedule(5, p3, NOW)
    // 间隔 = round(上一间隔 × 上一轮 ease)：round(6×2.7)=16、round(16×2.8)=45。
    expect([p1.intervalDays, p2.intervalDays, p3.intervalDays, p4.intervalDays]).toEqual([1, 6, 16, 45])
    expect([p2.easeFactor, p3.easeFactor, p4.easeFactor]).toEqual([2.7, 2.8, 2.9])
  })

  it('U4 ease 上限：2.9+完美→恰 3.0；3.0 保持；50 轮收敛 3.0 不越', () => {
    expect(nextSchedule(5, state({ easeFactor: 2.9 }), NOW).easeFactor).toBe(MAX_EASE_FACTOR)
    expect(nextSchedule(5, state({ easeFactor: 3.0 }), NOW).easeFactor).toBe(MAX_EASE_FACTOR)
    let s = state()
    for (let i = 0; i < 50; i++) s = nextSchedule(5, s, NOW)
    expect(s.easeFactor).toBe(MAX_EASE_FACTOR)
  })

  it('U5 ease 常态区不受影响：2.5→2.6（对照既有公式）', () => {
    expect(nextSchedule(5, state({ easeFactor: 2.5 }), NOW).easeFactor).toBe(2.6)
  })

  it('U6 grade<3 重置语义不变；遗留巨大态+失败→now+1 天不抛错', () => {
    const mature = state({ intervalDays: 30, reps: 5, easeFactor: MIN_EASE })
    const reset = nextSchedule(1, mature, NOW)
    expect(reset.intervalDays).toBe(FIRST_INTERVAL_DAYS)
    expect(reset.reps).toBe(0)
    expect(reset.nextReviewAt).toBe(NOW + DAY)
    // 遗留 ease 12 超上限：罚 0.8 后 11.2 被夹回上限带（有界化的唯一落点），不再随无界 ease 漂移。
    const legacy = state({ intervalDays: 104_000_000, easeFactor: 12, reps: 999 })
    const failed = nextSchedule(0, legacy, NOW)
    expect(failed.nextReviewAt).toBe(NOW + DAY)
    expect(failed.easeFactor).toBe(MAX_EASE_FACTOR)
  })

  it('U7 病理 now（grade≥3 分支）：不抛错且 ≤ 硬顶', () => {
    const s = nextSchedule(5, initialSchedule(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER)
    expect(Number.isSafeInteger(s.nextReviewAt!)).toBe(true)
    expect(s.nextReviewAt!).toBeLessThanOrEqual(MAX_REVIEW_AT_MS)
  })

  it('U8 病理 now（grade<3 分支）：第二出口同样钳制（漏钳分支哨兵）', () => {
    const s = nextSchedule(1, state({ easeFactor: 2.5 }), Number.MAX_SAFE_INTEGER)
    expect(s.nextReviewAt!).toBeLessThanOrEqual(MAX_REVIEW_AT_MS)
  })

  it('U9 initialSchedule 病理 now ≤ 硬顶', () => {
    expect(initialSchedule(Number.MAX_SAFE_INTEGER).nextReviewAt!).toBeLessThanOrEqual(MAX_REVIEW_AT_MS)
  })

  it('U10 存量巨大态自愈：grade5 把间隔与 ease 钳回上限', () => {
    const s = nextSchedule(5, state({ intervalDays: 104_000_000, easeFactor: 12, reps: 999 }), NOW)
    expect(s.intervalDays).toBe(MAX_INTERVAL_DAYS)
    expect(s.easeFactor).toBe(MAX_EASE_FACTOR)
    expect(s.nextReviewAt).toBe(NOW + MAX_INTERVAL_DAYS * DAY)
  })

  it('U11 不变量性质跑：200 步 grade 循环，每步全字段有界有限整数', () => {
    const grades = [0, 1, 2, 3, 4, 5] as const
    let s = initialSchedule(NOW)
    for (let i = 0; i < 200; i++) {
      s = nextSchedule(grades[i % 6]!, s, NOW + i * 7919)
      expect(Number.isFinite(s.nextReviewAt!)).toBe(true)
      expect(Number.isSafeInteger(s.nextReviewAt!)).toBe(true)
      expect(s.nextReviewAt!).toBeLessThanOrEqual(MAX_REVIEW_AT_MS)
      expect(s.intervalDays).toBeGreaterThanOrEqual(0)
      expect(s.intervalDays).toBeLessThanOrEqual(MAX_INTERVAL_DAYS)
      expect(s.easeFactor).toBeGreaterThanOrEqual(MIN_EASE)
      expect(s.easeFactor).toBeLessThanOrEqual(MAX_EASE_FACTOR)
    }
  })

  it('U12 饱和条目 isDue=false（真实 now）：永久排期、永不到期', () => {
    let s = initialSchedule(NOW)
    for (let i = 0; i < 30; i++) s = nextSchedule(5, s, NOW)
    expect(s.intervalDays).toBe(MAX_INTERVAL_DAYS)
    expect(isDue(s, NOW + 364 * DAY)).toBe(false)
  })

  it('U13 遗留守卫锚点：interval=0 ∧ reps≥2 遗留行 + 满分 → interval 钉 1 天不塌 0', () => {
    // 守卫锚点（审计 R1'-F7 修正可达性声称）：真实可达变体 = import 携带
    // review={intervalDays: 0, reps: 3}（isNum(0) 放行，import.ts:59-60）→ 乘法分支
    // round(0×ease)=0；无 Math.max(1,…) 守卫会塌 0 → nextReviewAt=now 立即到期。
    // （review_reps≥2 ∧ review 列缺失的回退态 sqlite.ts:1626 仅应用外直接 DB 操作可产出，
    // 守卫对其同样防御有效。）
    const legacy = state({ intervalDays: 0, reps: 2, easeFactor: 2.5 })
    const next = nextSchedule(5, legacy, NOW)
    expect(next.reps).toBe(3)
    expect(next.intervalDays).toBe(1)
    expect(next.nextReviewAt).toBe(NOW + DAY)
  })
})

describe('排桩（地点法）', () => {
  it('kind 映射固定房间，序号从 1 起递增', () => {
    const first = assignSlot('fact', {})
    expect(first).toEqual({ slot: { room: KIND_ROOM_IDS.fact, index: 1 }, openedNewRoom: false })
    const occupancy: Record<string, RoomOccupancy> = { [KIND_ROOM_IDS.fact]: { count: 3, maxIndex: 3 } }
    expect(assignSlot('fact', occupancy).slot).toEqual({ room: KIND_ROOM_IDS.fact, index: 4 })
  })

  it('满员（9）开「房名-2」，新房从 1 起', () => {
    const full: Record<string, RoomOccupancy> = { [KIND_ROOM_IDS.decision]: { count: ROOM_CAPACITY, maxIndex: ROOM_CAPACITY } }
    const next = assignSlot('decision', full)
    expect(next.slot).toEqual({ room: `${KIND_ROOM_IDS.decision}-2`, index: 1 })
    expect(next.openedNewRoom).toBe(true)
    // 二号房也满员：继续开三号房。
    const bothFull: Record<string, RoomOccupancy> = {
      [KIND_ROOM_IDS.decision]: { count: ROOM_CAPACITY, maxIndex: ROOM_CAPACITY },
      [`${KIND_ROOM_IDS.decision}-2`]: { count: ROOM_CAPACITY, maxIndex: ROOM_CAPACITY },
    }
    expect(assignSlot('decision', bothFull).slot).toEqual({ room: `${KIND_ROOM_IDS.decision}-3`, index: 1 })
  })

  it('空桩不回收：序号取 maxIndex+1 而非 count+1', () => {
    // 曾有 5 桩，其中 2 桩被遗忘腾出（count=3），下一个仍应落在 6 号位。
    const occupancy: Record<string, RoomOccupancy> = { [KIND_ROOM_IDS.episode]: { count: 3, maxIndex: 5 } }
    expect(assignSlot('episode', occupancy).slot).toEqual({ room: KIND_ROOM_IDS.episode, index: 6 })
  })

  it('不同 kind 互不干扰，各自落在自己的房间', () => {
    const occupancy: Record<string, RoomOccupancy> = {
      [KIND_ROOM_IDS.fact]: { count: 9, maxIndex: 9 },
      [KIND_ROOM_IDS.skill]: { count: 2, maxIndex: 2 },
    }
    expect(assignSlot('fact', occupancy).slot).toEqual({ room: `${KIND_ROOM_IDS.fact}-2`, index: 1 })
    expect(assignSlot('skill', occupancy).slot).toEqual({ room: KIND_ROOM_IDS.skill, index: 3 })
  })
})

describe('门牌规则评分（唯一 · 差异化 · 带日期）', () => {
  const empty = { existingCaptions: [], roomCaptions: [] }

  it('三原则全中得满分：合规长度 + 全库唯一 + 日期锚点 + 同房不撞前缀', () => {
    expect(scorePlacard('2026-09 端口改为 4000', empty)).toBe(1)
  })

  it('与全库既有门牌重复：失去唯一性分', () => {
    const context = { existingCaptions: ['2026-09 端口改为 4000'], roomCaptions: [] }
    expect(scorePlacard('2026-09 端口改为 4000', context)).toBe(0.6)
  })

  it('与同房邻牌前 6 字重复：失去差异化分', () => {
    const context = { existingCaptions: [], roomCaptions: ['部署端口是 4000 的第一版说明'] }
    // 合规 + 唯一（0.4）+ 前缀撞车不加分 + 无日期锚点 = 0.4。
    expect(scorePlacard('部署端口是 5000 的第二版说明', context)).toBe(0.4)
  })

  it('长度不合规不计「有效」两分，但日期锚点仍计', () => {
    expect(scorePlacard('端口', empty)).toBe(0)
    expect(scorePlacard('长'.repeat(31), empty)).toBe(0)
    // 超长（41 字）但带日期锚点：只剩日期分。
    expect(scorePlacard(`2026-09-11 ${'长'.repeat(30)}`, empty)).toBe(0.3)
  })

  it('无门牌记 0 分；低分给出补挂建议', () => {
    expect(scorePlacard(null, empty)).toBe(0)
    expect(scorePlacard(undefined, empty)).toBe(0)
    expect(placardImprovementHint(0.3)).toContain('门牌不合规')
    expect(placardImprovementHint(PLACARD_LOW_THRESHOLD)).toBeNull()
    expect(placardImprovementHint(1)).toBeNull()
  })
})
