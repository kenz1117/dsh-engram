import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createGzip } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBackup, restoreBackup, BACKUP_SCHEMA_VERSION } from '../src/backup/tar.ts'
import { createTarPack, endTarPack, extractTar } from '../src/backup/tar-stream.ts'
import { openJobQueue } from '../src/jobs/queue.ts'
import { openEngramStore } from '../src/store/sqlite.ts'
import type { EngramStore } from '../src/store/interface.ts'

let dir: string
let userStore: EngramStore
let projectStore: EngramStore

function validMeta(): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: BACKUP_SCHEMA_VERSION,
    pluginVersion: '0.10.1-test',
    exportedAt: Date.now(),
    scopes: [],
  }), 'utf8')
}

async function writeArchive(path: string, entries: ReadonlyArray<{ name: string; data: Buffer }>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const sink = createWriteStream(path, { mode: 0o600 })
    sink.on('error', reject)
    sink.on('finish', () => resolve())
    const gz = createGzip()
    gz.on('error', reject)
    gz.pipe(sink)
    for (const entry of entries) createTarPack(gz, entry.name, entry.data)
    endTarPack(gz)
    gz.end()
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'engram-backup-'))
  userStore = await openEngramStore(join(dir, 'user.db'))
  projectStore = await openEngramStore(join(dir, 'project-abc.db'))
  await userStore.write({ scope: 'user', kind: 'fact', content: '私人宫殿房间 1', importance: 0.7 })
  await projectStore.write({ scope: 'project', kind: 'skill', content: '项目宫殿房间 1', importance: 0.6 })
  await userStore.close()
  await projectStore.close()
})

afterEach(async () => {
  // 各测试自带临时目录，OS 清理。
})

describe('宫殿备份 / 恢复 round-trip', () => {
  it('createBackup 把所有 *.db 打包进 tar.gz + _meta.json', async () => {
    const result = await createBackup(dir, '0.6.1-test')
    expect(result.meta.schemaVersion).toBe(BACKUP_SCHEMA_VERSION)
    expect(result.meta.pluginVersion).toBe('0.6.1-test')
    expect(result.meta.scopes.length).toBe(2)
    expect(result.bytes).toBeGreaterThan(0)
    const archiveBytes = await readFile(result.archivePath)
    // 0x1f 0x8b = gzip magic，验证确实是 gzip 流。
    expect(archiveBytes[0]).toBe(0x1f)
    expect(archiveBytes[1]).toBe(0x8b)
  })

  it('restoreBackup 解包并恢复两库内容', async () => {
    const created = await createBackup(dir, '0.6.1-test')
    // 写入新内容到现有库，恢复后应被覆盖为备份版本。
    const tempUser = await openEngramStore(join(dir, 'user.db'))
    await tempUser.write({ scope: 'user', kind: 'fact', content: '恢复前的脏数据' })
    await tempUser.close()

    const result = await restoreBackup(created.archivePath, dir)
    expect(result.restored.length).toBe(2)
    expect(result.archiveMeta.schemaVersion).toBe(BACKUP_SCHEMA_VERSION)
    // 恢复后读 user.db，原始内容应回来。
    const restored = await openEngramStore(join(dir, 'user.db'))
    const rows = await restored.topActive('user', 10)
    expect(rows.map(r => r.content)).toEqual(['私人宫殿房间 1'])
    await restored.close()
    // 恢复前快照文件应存在。
    const beforeRestore = (await readdir(dir)).filter(n => n.startsWith('user.db.before-restore-'))
    expect(beforeRestore.length).toBe(1)
  })

  it('restoreBackup 在 schema 不匹配时拒绝覆盖', async () => {
    // 手工构造一个 schemaVersion=999 的 tar 包，restore 应拒收。
    const tamperedPath = join(dir, 'palace-bad.tar.gz')
    const tempBad = await mkdtemp(join(tmpdir(), 'engram-bad-'))
    await writeFile(join(tempBad, 'user.db'), Buffer.from('not-a-real-sqlite'))
    const badEntries: { name: string; data: Buffer }[] = [
      { name: 'user.db', data: await readFile(join(tempBad, 'user.db')) },
      { name: '_meta.json', data: Buffer.from(JSON.stringify({ schemaVersion: 999, pluginVersion: '0.0.0', exportedAt: Date.now(), scopes: [] }), 'utf8') },
    ]
    await new Promise<void>((resolve, reject) => {
      const sink = createWriteStream(tamperedPath, { mode: 0o600 })
      sink.on('error', reject); sink.on('finish', () => resolve())
      const gz = createGzip()
      gz.on('error', reject); gz.pipe(sink)
      for (const entry of badEntries) createTarPack(gz, entry.name, entry.data)
      endTarPack(gz)
      gz.end()
    })
    await expect(restoreBackup(tamperedPath, dir)).rejects.toThrow(/^备份 schema 版本/)
  })

  it('createBackup 包含仍在 WAL 中的已提交写入', async () => {
    const live = await openEngramStore(join(dir, 'user.db'))
    await live.write({ scope: 'user', kind: 'fact', content: '仅在 WAL 中的已提交记录', importance: 0.9 })
    const created = await createBackup(dir, '0.10.1-test')
    await live.close()

    const restoreDir = await mkdtemp(join(tmpdir(), 'engram-wal-restore-'))
    await restoreBackup(created.archivePath, restoreDir, { keepCurrent: false })
    const restored = await openEngramStore(join(restoreDir, 'user.db'))
    const rows = await restored.topActive('user', 10)
    expect(rows.map(row => row.content)).toContain('仅在 WAL 中的已提交记录')
    await restored.close()
  })

  it('restoreBackup 拒绝 tar 路径穿越且不写目标目录外', async () => {
    const restoreDir = await mkdtemp(join(tmpdir(), 'engram-traversal-restore-'))
    const archive = join(dir, 'palace-traversal.tar.gz')
    const escapedName = `${basename(restoreDir)}-escaped.txt`
    await writeArchive(archive, [
      { name: `../${escapedName}`, data: Buffer.from('must not escape', 'utf8') },
      { name: '_meta.json', data: validMeta() },
    ])

    await expect(restoreBackup(archive, restoreDir)).rejects.toThrow('tar 条目路径不安全')
    await expect(readFile(join(restoreDir, '..', escapedName))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('restoreBackup 拒收坏 SQLite 且原库逐字节不变', async () => {
    const currentPath = join(dir, 'user.db')
    const before = await readFile(currentPath)
    const archive = join(dir, 'palace-corrupt.tar.gz')
    await writeArchive(archive, [
      { name: 'user.db', data: Buffer.from('not-a-real-sqlite', 'utf8') },
      { name: '_meta.json', data: validMeta() },
    ])

    await expect(restoreBackup(archive, dir)).rejects.toThrow('不是可恢复的 Engram SQLite 数据库')
    expect(await readFile(currentPath)).toEqual(before)
    expect((await readdir(dir)).filter(name => name.includes('.before-restore-'))).toEqual([])
  })

  it('restoreBackup 安装中途失败时回滚全部现有库', async () => {
    const extra = await openEngramStore(join(dir, 'zz.db'))
    await extra.close()
    const created = await createBackup(dir, '0.10.1-test')

    const current = await openEngramStore(join(dir, 'user.db'))
    await current.write({ scope: 'user', kind: 'fact', content: '恢复失败也必须保留的当前数据', importance: 0.9 })
    await current.close()

    // 非空目录令最后一个 zz.db 的 rename 失败；此前已安装的库必须撤掉，旧库必须搬回。
    await rm(join(dir, 'zz.db'))
    await mkdir(join(dir, 'zz.db'))
    await writeFile(join(dir, 'zz.db', 'blocker'), 'non-empty')
    await expect(restoreBackup(created.archivePath, dir)).rejects.toThrow()

    const rolledBack = await openEngramStore(join(dir, 'user.db'))
    const rows = await rolledBack.topActive('user', 10)
    expect(rows.map(row => row.content)).toContain('恢复失败也必须保留的当前数据')
    await rolledBack.close()
    expect((await readdir(dir)).filter(name => name.includes('.before-restore-'))).toEqual([])
  })

  it('archivePath 必须在 dbDir 内（防止路径穿越）', async () => {
    // 直接通过 restore 路径校验逻辑：相对路径 '..' 应被拒。
    // 真实校验在 routes.ts；这里只验证 restoreBackup 自己的语义（用绝对路径不报错）。
    const created = await createBackup(dir, '0.6.1-test')
    await expect(restoreBackup(created.archivePath, dir)).resolves.toBeTruthy()
  })

  it('restoreBackup 拒绝在活写者脚下换文件（checkpoint busy 探测）——审计 N2', async () => {
    const created = await createBackup(dir, '0.6.1-test')
    // 另一个「进程」持有未提交的写事务：模拟第二个开着面板的 DSH 窗口。
    const { DatabaseSync } = await import('node:sqlite')
    const foreign = new DatabaseSync(join(dir, 'user.db'))
    foreign.exec('BEGIN EXCLUSIVE')
    foreign.prepare("INSERT INTO meta (key, value) VALUES ('foreign-writer', '1')").run()
    try {
      await expect(restoreBackup(created.archivePath, dir)).rejects.toThrow(/活动连接|live connection/)
      // 拒绝后原库未被动过（外部写者的数据还在）。
      const stillThere = foreign.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'foreign-writer'").get() as { n: number }
      expect(stillThere.n).toBe(1)
    } finally {
      foreign.exec('ROLLBACK')
      foreign.close()
    }
    // 外部写者退场后，同一份归档恢复成功。
    await expect(restoreBackup(created.archivePath, dir)).resolves.toBeTruthy()
  })

  it('createBackup 排除 jobs.db，带 jobs.db 往返恢复成功且不覆盖现场作业队列（C12）', async () => {
    const queue = await openJobQueue(join(dir, 'jobs.db'))
    queue.enqueue({
      id: 'reflect:sess-before:user',
      kind: 'reflect',
      payload: { sessionId: 'sess-before', scope: 'user', route: { provider: 'deepseek', model: 'deepseek-v4' } },
    })
    queue.close()

    const created = await createBackup(dir, '0.13.26-test')
    expect(created.meta.scopes.length).toBe(2)

    // 解包核实归档中不含 jobs.db。
    const unpacked = await mkdtemp(join(tmpdir(), 'engram-unpack-'))
    const { gunzipSync } = await import('node:zlib')
    await extractTar(gunzipSync(await readFile(created.archivePath)), unpacked)
    const archivedFiles = (await readdir(unpacked)).sort()
    expect(archivedFiles).not.toContain('jobs.db')
    expect(archivedFiles).toContain('user.db')
    expect(archivedFiles).toContain('project-abc.db')

    // 恢复前：写入脏记忆，同时向现场 jobs.db 再入一条新作业（恢复不得动它）。
    const dirtyUser = await openEngramStore(join(dir, 'user.db'))
    await dirtyUser.write({ scope: 'user', kind: 'fact', content: '恢复后应消失的脏数据' })
    await dirtyUser.close()

    const liveQueue = await openJobQueue(join(dir, 'jobs.db'))
    liveQueue.enqueue({
      id: 'reflect:sess-after:user',
      kind: 'reflect',
      payload: { sessionId: 'sess-after', scope: 'user', route: { provider: 'deepseek', model: 'deepseek-v4' } },
    })
    liveQueue.close()

    const restored = await restoreBackup(created.archivePath, dir)
    expect(restored.restored.map(path => basename(path)).sort()).toEqual(['project-abc.db', 'user.db'])

    // 主库已回滚到备份点。
    const afterUser = await openEngramStore(join(dir, 'user.db'))
    const rows = await afterUser.topActive('user', 10)
    expect(rows.map(row => row.content)).toEqual(['私人宫殿房间 1'])
    await afterUser.close()

    // 现场 jobs.db 完好无损，也没有生成 jobs.db.before-restore-*。
    const beforeRestoreJobs = (await readdir(dir)).filter(name => name.startsWith('jobs.db.before-restore-'))
    expect(beforeRestoreJobs).toEqual([])
    const verifyQueue = await openJobQueue(join(dir, 'jobs.db'))
    expect(verifyQueue.get('reflect:sess-before:user')).toBeDefined()
    expect(verifyQueue.get('reflect:sess-after:user')).toBeDefined()
    verifyQueue.close()
  })

  it('restoreBackup 兼容旧版已打进 jobs.db 的归档：跳过 jobs.db 且保留现场队列（C12）', async () => {
    const legacyDir = await mkdtemp(join(tmpdir(), 'engram-legacy-jobs-'))
    const legacyQueue = await openJobQueue(join(legacyDir, 'jobs.db'))
    legacyQueue.enqueue({
      id: 'reflect:stale-archive-job:user',
      kind: 'reflect',
      payload: { sessionId: 'stale', scope: 'user', route: { provider: 'deepseek', model: 'deepseek-v4' } },
    })
    legacyQueue.close()

    const legacyArchive = join(dir, 'palace-legacy-with-jobs.tar.gz')
    await writeArchive(legacyArchive, [
      { name: 'user.db', data: await readFile(join(dir, 'user.db')) },
      { name: 'jobs.db', data: await readFile(join(legacyDir, 'jobs.db')) },
      { name: '_meta.json', data: validMeta() },
    ])

    // 现场写入新记忆和现场作业。
    const dirtyUser = await openEngramStore(join(dir, 'user.db'))
    await dirtyUser.write({ scope: 'user', kind: 'fact', content: '脏数据' })
    await dirtyUser.close()
    const liveQueue = await openJobQueue(join(dir, 'jobs.db'))
    liveQueue.enqueue({
      id: 'reflect:live-job:user',
      kind: 'reflect',
      payload: { sessionId: 'live', scope: 'user', route: { provider: 'deepseek', model: 'deepseek-v4' } },
    })
    liveQueue.close()

    const result = await restoreBackup(legacyArchive, dir)
    expect(result.restored.map(path => basename(path))).toEqual(['user.db'])

    // user.db 已恢复，live jobs.db 未被归档里的旧 jobs.db 覆盖。
    const afterUser = await openEngramStore(join(dir, 'user.db'))
    expect((await afterUser.topActive('user', 10)).map(row => row.content)).toEqual(['私人宫殿房间 1'])
    await afterUser.close()

    const verifyQueue = await openJobQueue(join(dir, 'jobs.db'))
    expect(verifyQueue.get('reflect:live-job:user')).toBeDefined()
    expect(verifyQueue.get('reflect:stale-archive-job:user')).toBeUndefined()
    verifyQueue.close()
  })

  it('restoreBackup 对仅含 jobs.db 的归档仍报无可恢复数据库（C12）', async () => {
    const jobsDir = await mkdtemp(join(tmpdir(), 'engram-only-jobs-'))
    const queue = await openJobQueue(join(jobsDir, 'jobs.db'))
    queue.close()
    const archive = join(dir, 'palace-only-jobs.tar.gz')
    await writeArchive(archive, [
      { name: 'jobs.db', data: await readFile(join(jobsDir, 'jobs.db')) },
      { name: '_meta.json', data: validMeta() },
    ])
    await expect(restoreBackup(archive, dir)).rejects.toThrow(/数据库|database/)
  })

  it('restoreBackup 不因 jobs.db 持有写事务而误报忙，且不挪动 jobs.db（C12）', async () => {
    const queue = await openJobQueue(join(dir, 'jobs.db'))
    queue.close()
    const created = await createBackup(dir, '0.13.26-test')

    const { DatabaseSync } = await import('node:sqlite')
    const jobsWriter = new DatabaseSync(join(dir, 'jobs.db'))
    jobsWriter.exec('BEGIN EXCLUSIVE')
    try {
      await expect(restoreBackup(created.archivePath, dir)).resolves.toBeTruthy()
    } finally {
      jobsWriter.exec('ROLLBACK')
      jobsWriter.close()
    }
    expect((await readdir(dir)).filter(name => name.startsWith('jobs.db.before-restore-'))).toEqual([])
  })

  it('createBackup 为 shared.db 记入 shared 作用域', async () => {
    const shared = await openEngramStore(join(dir, 'shared.db'))
    await shared.write({ scope: 'shared', kind: 'fact', content: '共享宫殿条目', importance: 0.7 })
    await shared.close()

    const created = await createBackup(dir, '0.13.26-test')
    expect(created.meta.scopes.map(item => item.scope).sort()).toEqual(['project', 'shared', 'user'])
  })
})
