import { afterEach, describe, expect, it, vi } from 'vitest'
// 跟随解析（#74）的纯函数层：零 react 依赖，client 测试不经组件渲染直接验证。
// 会话记忆 createCurrentSessionMemory 也住在本模块，用假定时器覆盖。
import { createCurrentSessionMemory, currentSessionIdOf, matchSessionPalace, pathKey, pickFollowSession } from '../src/client/follow.ts'
import type { SessionListLike, SessionRowLike } from '../src/client/follow.ts'

/** 行工厂：只给关心的字段。 */
const row = (id: string, extra: Omit<SessionRowLike, 'id'> = {}): SessionRowLike => ({ id, ...extra })

describe('pickFollowSession（#74 跟随会话四级解析）', () => {
  it('第 1 级：主列持有行（retainedBy.mainView > 0）赢过 current 与记忆', () => {
    const snapshot: SessionListLike = {
      current: 'cur',
      byId: {
        cur: row('cur', { retainedBy: { mainView: 0 } }),
        main: row('main', { retainedBy: { mainView: 2 } }),
      },
    }
    expect(pickFollowSession(snapshot, 'remembered')?.id).toBe('main')
  })

  it('第 1 级按 ids 顺序取首个主列持有行；无 ids 时按 byId 键序', () => {
    const withIds: SessionListLike = {
      ids: ['b', 'a'],
      byId: {
        a: row('a', { retainedBy: { mainView: 1 } }),
        b: row('b', { retainedBy: { mainView: 1 } }),
      },
    }
    expect(pickFollowSession(withIds, null)?.id).toBe('b')
    const withoutIds: SessionListLike = {
      byId: {
        a: row('a', { retainedBy: { mainView: 1 } }),
        b: row('b', { retainedBy: { mainView: 1 } }),
      },
    }
    expect(pickFollowSession(withoutIds, null)?.id).toBe('a')
  })

  it('第 2 级：current 命中 byId 行时返回该行本体', () => {
    const snapshot: SessionListLike = {
      current: 'cur',
      byId: { cur: row('cur', { cwd: '/tmp/proj' }) },
    }
    const picked = pickFollowSession(snapshot, null)
    expect(picked).toBe(snapshot.byId?.cur)
    expect(picked?.cwd).toBe('/tmp/proj')
  })

  it('第 2 级：current 不在 byId 里时给 { id } 占位行（旧宿主没有 byId）', () => {
    expect(pickFollowSession({ current: 'cur' }, null)).toEqual({ id: 'cur' })
    expect(pickFollowSession({}, 'old')).toEqual({ id: 'old' })
  })

  it('第 3 级：只有 1、2 落空才用记忆的 id；空串记忆不算', () => {
    const snapshot: SessionListLike = {
      current: 'cur',
      byId: {
        cur: row('cur'),
        old: row('old', { retainedBy: { mainView: 0 } }),
      },
    }
    expect(pickFollowSession(snapshot, 'old')?.id).toBe('cur')
    expect(pickFollowSession({ byId: { old: row('old') } }, 'old')?.id).toBe('old')
    expect(pickFollowSession({ byId: { old: row('old') } }, '')?.id).toBeUndefined()
  })

  it('第 4 级：取 updatedAt 最大的非空、非子代理行；并列取先出现', () => {
    const snapshot: SessionListLike = {
      byId: {
        early: row('early', { updatedAt: 100 }),
        late: row('late', { updatedAt: 300 }),
        tie: row('tie', { updatedAt: 300 }),
        blank: row('blank', { updatedAt: 900, blank: true }),
        agent: row('agent', { updatedAt: 900, origin: 'subagent' }),
        stale: row('stale', { updatedAt: 200 }),
      },
    }
    expect(pickFollowSession(snapshot, null)?.id).toBe('late')
  })

  it('第 4 级：updatedAt 缺或非数值的行不参与', () => {
    const snapshot: SessionListLike = {
      byId: {
        noTime: row('noTime'),
        timed: row('timed', { updatedAt: 1 }),
      },
    }
    expect(pickFollowSession(snapshot, null)?.id).toBe('timed')
    expect(pickFollowSession({ byId: { noTime: row('noTime') } }, null)?.id).toBeUndefined()
  })

  it('null / undefined 清单：无记忆 → undefined；有记忆 → { id } 占位', () => {
    expect(pickFollowSession(null, null)).toBeUndefined()
    expect(pickFollowSession(undefined, null)).toBeUndefined()
    expect(pickFollowSession(null, 'kept')).toEqual({ id: 'kept' })
  })
})

describe('currentSessionIdOf（会话记忆的记录判定）', () => {
  it('首个主列持有行的 id 优先', () => {
    const snapshot: SessionListLike = {
      current: 'cur',
      byId: {
        cur: row('cur', { retainedBy: { mainView: 1 } }),
        main: row('main', { retainedBy: { mainView: 5 } }),
      },
    }
    expect(currentSessionIdOf(snapshot)).toBe('cur')
  })

  it('没有主列持有时退非空 current；空串 / 缺席 → null', () => {
    expect(currentSessionIdOf({ current: 'cur', byId: { cur: row('cur') } })).toBe('cur')
    expect(currentSessionIdOf({ current: '', byId: { cur: row('cur') } })).toBeNull()
    expect(currentSessionIdOf({})).toBeNull()
    expect(currentSessionIdOf(null)).toBeNull()
    expect(currentSessionIdOf(undefined)).toBeNull()
  })
})

describe('pathKey（路径比较键）', () => {
  it('统一分隔符、去尾斜杠、小写', () => {
    expect(pathKey('/Users/ken/Proj/')).toBe('\\users\\ken\\proj')
    expect(pathKey('C:\\Users\\Ken\\Proj')).toBe('c:\\users\\ken\\proj')
    expect(pathKey('/Users/ken/Proj\\\\')).toBe('\\users\\ken\\proj')
    expect(pathKey('/Users/ken/Proj')).toBe(pathKey('\\Users\\KEN\\Proj\\'))
  })
})

describe('matchSessionPalace（跟随会话 → 项目宫殿分库）', () => {
  const palaces = [
    { dbName: 'project-aaa.db', path: '/home/ken/alpha', workspaceId: 'ws-alpha' as string | null, kind: 'workspace' as const },
    { dbName: 'project-bbb.db', path: '/home/ken/beta', workspaceId: null, kind: 'session' as const },
    { dbName: 'project-ccc.db', path: null, workspaceId: null, kind: 'session' as const },
  ]
  const workspaces = [
    { workspaceId: 'ws-alpha', path: '/home/ken/alpha', sessionIds: ['s1', 's2'] },
    { workspaceId: 'ws-beta', path: '/home/ken/beta', sessionIds: ['in-beta'] },
  ]

  it('(a) 会话归属工作区 → 按 workspaceId 直接命中分库', () => {
    const session = row('s1')
    expect(matchSessionPalace(palaces, workspaces, session)?.dbName).toBe('project-aaa.db')
  })

  it('(a) workspaceId 对不上 → 按工作区路径匹配（经 pathKey 归一）', () => {
    // 宿主注册表有 ws-beta，但 host 清单里该分库 workspaceId 为 null、路径写法不同。
    const messy = [{ ...palaces[1]!, path: '/HOME/Ken/beta/' }]
    expect(matchSessionPalace(messy, workspaces, row('in-beta'))?.dbName).toBe('project-bbb.db')
  })

  it('(b) 会话不归属任何工作区 → 按会话 cwd 路径匹配', () => {
    expect(matchSessionPalace(palaces, workspaces, row('wanderer', { cwd: '/home/ken/beta' }))?.dbName).toBe('project-bbb.db')
    expect(matchSessionPalace(palaces, undefined, row('wanderer', { cwd: '/home/ken/beta' }))?.dbName).toBe('project-bbb.db')
  })

  it('(c) 全部落空 → undefined；palaces 缺席 / session 缺席同样 undefined', () => {
    const session = row('wanderer', { cwd: '/elsewhere' })
    expect(matchSessionPalace(palaces, workspaces, session)).toBeUndefined()
    expect(matchSessionPalace(null, workspaces, session)).toBeUndefined()
    expect(matchSessionPalace(undefined, workspaces, session)).toBeUndefined()
    expect(matchSessionPalace(palaces, workspaces, undefined)).toBeUndefined()
    // path 为 null 的分库不参与路径匹配。
    expect(matchSessionPalace([{ dbName: 'project-ccc.db', path: null, workspaceId: null }], workspaces, row('wanderer', { cwd: '/x' }))).toBeUndefined()
  })
})

describe('pickFollowSession 第 3 级：记忆的会话已被删除', () => {
  it('清单非空且不含记忆 id → 不抱死占位行，落到最近活动的会话', () => {
    const snapshot: SessionListLike = {
      byId: { other: row('other', { updatedAt: 10 }), newer: row('newer', { updatedAt: 20 }) },
    }
    expect(pickFollowSession(snapshot, 'deleted')?.id).toBe('newer')
  })

  it('清单为空（尚未加载完）→ 照旧用 { id } 占位行，不误判成已删除', () => {
    expect(pickFollowSession({ byId: {} }, 'kept')).toEqual({ id: 'kept' })
  })

  it('清单没有 byId（旧宿主）→ 照旧用占位行', () => {
    expect(pickFollowSession({}, 'kept')).toEqual({ id: 'kept' })
  })
})

describe('createCurrentSessionMemory（#74：从插件装载起记住主列会话）', () => {
  afterEach(() => { vi.useRealTimers() })

  /** 可控的会话清单源：快照可改，改完通知订阅者；退订可观测。 */
  function fakeSource(initial: SessionListLike) {
    let snapshot = initial
    const listeners = new Set<() => void>()
    const service = {
      list: {
        getSnapshot: (): SessionListLike => snapshot,
        subscribe: (listener: () => void): (() => void) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    }
    return {
      service,
      set(next: SessionListLike): void {
        snapshot = next
        for (const listener of listeners) listener()
      },
      listenerCount: (): number => listeners.size,
    }
  }

  it('装载即记主列会话；面板占住主列后线索清空，记忆保持不变；dispose 退订', () => {
    const source = fakeSource({ byId: { a1: row('a1', { retainedBy: { mainView: 1 } }) } })
    const recall = createCurrentSessionMemory(() => source.service)
    expect(recall()).toBe('a1')
    // 面板占住主列：宿主清掉 current 与主列持有（#74 的现场）。
    source.set({ byId: { a1: row('a1') } })
    expect(recall()).toBe('a1')
    // 换了会话：记忆跟着换。
    source.set({ current: 'b1', byId: { b1: row('b1') } })
    expect(recall()).toBe('b1')
    expect(source.listenerCount()).toBe(1)
    recall.dispose()
    expect(source.listenerCount()).toBe(0)
  })

  it('没有主列会话也没有 current 时不记任何东西', () => {
    const source = fakeSource({ byId: { x: row('x') } })
    const recall = createCurrentSessionMemory(() => source.service)
    expect(recall()).toBeNull()
    recall.dispose()
  })

  it('服务晚挂载：每秒重试，到手即订阅并记下；dispose 之后不再重试', () => {
    vi.useFakeTimers()
    let service: ReturnType<typeof fakeSource>['service'] | undefined
    const recall = createCurrentSessionMemory(() => service)
    expect(recall()).toBeNull()
    vi.advanceTimersByTime(3000)
    expect(recall()).toBeNull()
    service = fakeSource({ current: 'late' }).service
    vi.advanceTimersByTime(1000)
    expect(recall()).toBe('late')
    const attached = service
    recall.dispose()
    vi.advanceTimersByTime(5000)
    expect(attached.list.getSnapshot().current).toBe('late')
  })
})
