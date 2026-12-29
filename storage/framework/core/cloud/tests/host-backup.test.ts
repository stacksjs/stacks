import type { BackupInventory } from '../src/host-backup/inventory'
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHostBackup } from '../src/host-backup/backup'
import { discoverManagedProjects, retireMissingDatabase } from '../src/host-backup/inventory'
import { atomicDump, readJson, saveJson, sqliteSnapshot, withScratch } from '../src/host-backup/io'
import { staleRecoveryProviders } from '../src/host-backup/project-recovery'
import { ResticArchive } from '../src/host-backup/restic'

test('the short recovery point uses the snapshot source time for every independent repository', () => {
  const snapshot = { timestamp: 9900, source_timestamp: 9100, snapshot: 'fixture', databases: 1, restore_verified: true }
  const status = { projects: { fixture: { aws: snapshot, hetzner: { ...snapshot, source_timestamp: 9099 } } } }
  expect(staleRecoveryProviders(status, 'fixture', ['aws', 'hetzner'], 10_000)).toEqual(['hetzner'])
  expect(staleRecoveryProviders({ projects: { fixture: { aws: { ...snapshot, source_timestamp: 10_001 } } } }, 'fixture', ['aws', 'hetzner'], 10_000)).toEqual(['aws', 'hetzner'])
})

test('discovers databases in shared storage and retains the history of retired selections', async () => {
  await withScratch(join(tmpdir(), 'host-inventory-'), async (root) => {
    const site = join(root, 'example-main')
    const storage = join(site, 'shared/storage/.private')
    mkdirSync(storage, { recursive: true })
    mkdirSync(join(site, '.ts-cloud'))
    writeFileSync(join(site, '.ts-cloud/owner'), 'example\n')
    symlinkSync('shared', join(site, 'current'))
    const database = join(storage, 'live.sqlite')
    writeFileSync(database, '')
    const unrelated = join(root, 'unrelated')
    mkdirSync(unrelated)
    writeFileSync(join(unrelated, 'outside.sqlite'), '')
    symlinkSync(unrelated, join(storage, 'linked-directory'))
    const projects = discoverManagedProjects(root, root)
    expect(projects.example?.sqlite).toEqual([realpathSync(database)])

    const fixture = { postgres: ['fixture'] }
    const inventory: BackupInventory = { repositories: {}, projects: { ...projects, fixture } }
    expect(() => retireMissingDatabase(inventory, 'fixture', new Set(['fixture']))).toThrow('live database')
    inventory.projects.fixture = { ...fixture, files: ['/keep'] }
    expect(() => retireMissingDatabase(inventory, 'fixture', new Set())).toThrow('database-only')
    inventory.projects.fixture = fixture
    retireMissingDatabase(inventory, 'fixture', new Set())
    expect(inventory.projects.fixture).toBeUndefined()
    expect(inventory.projects.example).toEqual(projects.example)
    expect(inventory.retired_databases?.[0]?.specification).toEqual(fixture)
  })
})

test.skipIf(!Bun.which('restic') || !Bun.which('sqlite3'))('backs up and restores SQLite from two independent Restic repositories', async () => {
  await withScratch(join(tmpdir(), 'host-restic-'), async (root) => {
    const source = join(root, 'source.sqlite')
    const state = join(root, 'status.json')
    using db = new Database(source)
    db.run('PRAGMA journal_mode = WAL')
    db.run('CREATE TABLE messages (body TEXT)')
    db.run("INSERT INTO messages VALUES ('durable')")

    const repositories: Record<string, string> = {}
    for (const provider of ['first', 'second']) {
      const config = join(root, `${provider}.env`)
      writeFileSync(config, `RESTIC_REPOSITORY=${join(root, provider)}\nRESTIC_PASSWORD=fixture-only\n`, { mode: 0o600 })
      await new ResticArchive(config, provider).run('init')
      repositories[provider] = config
    }
    await runHostBackup({ repositories, projects: { fixture: { sqlite: [source] } }, staging: join(root, 'stage') }, state, { preserveBackups: true })
    expect(readJson<{ projects: Record<string, Record<string, { restore_verified: boolean }>> }>(state).projects.fixture).toMatchObject({
      first: { restore_verified: true },
      second: { restore_verified: true },
    })
    const archive = new ResticArchive(repositories.first!, 'first')
    const [snapshot] = await archive.snapshots('--tag', 'app-daily,project:fixture')
    const target = join(root, 'verified.sqlite')
    await archive.restoreVerifiedFile(snapshot!.id, join(root, 'stage/fixture/databases/0-source.sqlite'), target)
    using recovered = new Database(target, { readonly: true })
    expect(recovered.query('SELECT body FROM messages').get()).toEqual({ body: 'durable' })
  })
}, 60_000)

test.skipIf(!Bun.which('sqlite3'))('snapshots committed WAL data without modifying the live database', async () => {
  await withScratch(join(tmpdir(), 'host-sqlite-'), async (root) => {
    const source = join(root, 'source.sqlite')
    const target = join(root, 'snapshot.sqlite')
    using db = new Database(source)
    db.run('PRAGMA journal_mode = WAL')
    db.run('CREATE TABLE messages (body TEXT)')
    db.run("INSERT INTO messages VALUES ('committed')")
    await sqliteSnapshot(source, target)
    using recovered = new Database(target, { readonly: true })
    expect(recovered.query('SELECT body FROM messages').get()).toEqual({ body: 'committed' })
    expect(readdirSync(root).filter(name => name.startsWith('.sqlite-'))).toEqual([])
  })
})

test.skipIf(!Bun.which('sqlite3'))('finishes a snapshot while another process keeps writing', async () => {
  await withScratch(join(tmpdir(), 'host-sqlite-busy-'), async (root) => {
    const source = join(root, 'source.sqlite')
    const target = join(root, 'snapshot.sqlite')
    using db = new Database(source)
    db.run('PRAGMA journal_mode = WAL')
    db.run('CREATE TABLE payload (body BLOB)')
    db.run('CREATE TABLE writes (id INTEGER PRIMARY KEY)')
    db.run('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) INSERT INTO payload SELECT randomblob(100000) FROM n')
    const writer = Bun.spawn([process.execPath, '-e', `
      const { Database } = require('bun:sqlite')
      const db = new Database(${JSON.stringify(source)})
      db.run('PRAGMA busy_timeout = 30000')
      while (true) { db.run('INSERT INTO writes DEFAULT VALUES'); Bun.sleepSync(2) }
    `], { cwd: root, stdout: 'ignore', stderr: 'ignore' })
    const writes = () => db.query<{ total: number }, []>('SELECT count(*) AS total FROM writes').get()!.total
    try {
      while (writes() === 0) {
        expect(writer.exitCode).toBeNull()
        await Bun.sleep(10)
      }
      const before = writes()
      await sqliteSnapshot(source, target)
      expect(writes()).toBeGreaterThan(before)
    }
    finally {
      writer.kill('SIGKILL')
      await writer.exited
    }
    using recovered = new Database(target, { readonly: true })
    expect(recovered.query('SELECT count(*) AS total FROM payload').get()).toEqual({ total: 1000 })
  })
}, 20_000)

test.skipIf(!Bun.which('sqlite3'))('snapshots a database that does not use WAL', async () => {
  await withScratch(join(tmpdir(), 'host-sqlite-rollback-'), async (root) => {
    const source = join(root, 'source.sqlite')
    const target = join(root, 'snapshot.sqlite')
    using db = new Database(source)
    db.run('CREATE TABLE messages (body TEXT)')
    db.run("INSERT INTO messages VALUES ('committed')")
    await sqliteSnapshot(source, target)
    using recovered = new Database(target, { readonly: true })
    expect(recovered.query('SELECT body FROM messages').get()).toEqual({ body: 'committed' })
  })
})

test.skipIf(!Bun.which('prlimit'))('stops a dump that would leave no room for its recovery copies', async () => {
  await withScratch(join(tmpdir(), 'host-dump-limit-'), async (root) => {
    const target = join(root, 'fixture.dump')
    await atomicDump(target, ['head', '-c', '4096', '/dev/zero'], undefined, 1)
    expect(Bun.file(target).size).toBe(4096)

    // Enough copies to shrink this dump's share of the disk below its size.
    const oversized = atomicDump(target, ['head', '-c', '8000000', '/dev/zero'], undefined, 1_000_000)
    await expect(oversized).rejects.toThrow(`Insufficient snapshot/recovery space in ${root}`)
    expect(Bun.file(target).size).toBe(4096)
    expect(readdirSync(root)).toEqual(['fixture.dump'])
  })
})

test('records the MySQL backup workspace and byte counts when the dump cannot fit', async () => {
  await withScratch(join(tmpdir(), 'host-mysql-capacity-'), async (root) => {
    const state = join(root, 'state.json')
    const staging = join(root, 'stage')
    const mysql = join(root, 'mysql')
    const mysqldump = join(root, 'mysqldump')
    writeFileSync(mysql, '#!/bin/sh\nprintf "%s\\n" 1000000000000000\n', { mode: 0o700 })
    writeFileSync(mysqldump, '#!/bin/sh\nexit 9\n', { mode: 0o700 })
    const config = join(root, 'restic.env')
    writeFileSync(config, `RESTIC_REPOSITORY=${join(root, 'restic')}\nRESTIC_PASSWORD=fixture-only\n`, { mode: 0o600 })
    const inventory: BackupInventory = {
      repositories: { fixture: config },
      projects: { fixture: { mysql: [{ binary: mysqldump, database: 'fixture', socket: join(root, 'mysql.sock') }] } },
      staging,
    }

    await expect(runHostBackup(inventory, state, { preserveBackups: true })).rejects.toThrow('Backup failures: fixture')
    const status = readJson<{ projects: { fixture: { error: string } } }>(state)
    expect(status.projects.fixture.error).toContain(`Insufficient MySQL snapshot/recovery space in ${join(staging, 'fixture')}`)
    expect(status.projects.fixture.error).toMatch(/requires 4000002147483648 bytes with [0-9]+ bytes available/)
  })
})

test('retry backs up missing, stale and failed groups and verifies each provider without pruning', async () => {
  await withScratch(join(tmpdir(), 'host-retry-'), async (root) => {
    const state = join(root, 'state.json')
    const now = Math.floor(Date.now() / 1000)
    const fresh = { restore_verified: true, timestamp: now, snapshot: 'old-id', databases: 0 }
    const stale = { ...fresh, timestamp: now - 37 * 3600 }
    saveJson(state, { projects: {
      ready: { aws: fresh, hetzner: fresh },
      stale: { aws: fresh, hetzner: stale },
      partial: { aws: fresh },
      unverified: { aws: fresh, hetzner: { ...fresh, restore_verified: false } },
      failed: { aws: fresh, hetzner: fresh, error: 'failed' },
    } })
    const inventory: BackupInventory = {
      repositories: { aws: 'unused', hetzner: 'unused' },
      projects: { ready: {}, stale: {}, partial: {}, unverified: {}, failed: {}, new: {} },
      staging: join(root, 'stage'),
    }
    const calls: string[][] = []
    const archive = {
      async run(...args: string[]) {
        calls.push(args)
        return '{"message_type":"summary","snapshot_id":"new-id"}'
      },
      async restore(_snapshot: string, path: string, to: string) {
        copyFileSync(path, to)
      },
      async restoreVerifiedFile(_snapshot: string, path: string, to: string) {
        copyFileSync(path, to)
      },
      async snapshots() {
        return []
      },
      async checkPackPartition() {},
    }
    const archives = { aws: archive, hetzner: archive }
    let cleared = 0
    const options = { retryFailed: true, preserveBackups: true, onRecovered: async () => { cleared += 1 } }
    await runHostBackup(inventory, state, options, archives)
    expect(calls.map(args => [args[0], args[7]])).toEqual(
      ['stale', 'partial', 'unverified', 'failed', 'new'].flatMap(project => [['backup', `project:${project}`], ['backup', `project:${project}`]]),
    )
    const status = readJson<{ projects: Record<string, { hetzner: typeof fresh }> }>(state)
    expect(status.projects.ready?.hetzner.snapshot).toBe('old-id')
    expect(status.projects.failed?.hetzner.snapshot).toBe('new-id')

    await runHostBackup(inventory, state, options, archives)
    expect(calls).toHaveLength(10)
    expect(cleared).toBe(1)
  })
})

test('checks both Restic repositories and advances only the provider that passed', async () => {
  await withScratch(join(tmpdir(), 'host-pack-check-'), async (root) => {
    const state = join(root, 'status.json')
    saveJson(state, { checks: { aws: { partition: 7, timestamp: 1 }, hetzner: { partition: 6, timestamp: 1 } } })
    const archive = {
      async run() { return '' },
      async restore() {},
      async restoreVerifiedFile() {},
      async snapshots() { return [] },
    }
    const attempted: number[] = []
    const inventory = { repositories: {}, projects: {} }
    const archives = {
      aws: { ...archive, async checkPackPartition(partition: number) { attempted.push(partition); throw new Error('offline') } },
      hetzner: { ...archive, async checkPackPartition(partition: number) { attempted.push(partition) } },
    }
    await expect(runHostBackup(inventory, state, { check: true }, archives)).rejects.toThrow('failed for aws')
    expect(attempted).toEqual([1, 7])
    expect(readJson(state)).toMatchObject({ checks: { aws: { partition: 7, timestamp: 1 }, hetzner: { partition: 7 } } })

    attempted.length = 0
    await runHostBackup(inventory, state, { checkProvider: 'hetzner' }, archives)
    expect(attempted).toEqual([1])
    expect(readJson(state)).toMatchObject({ checks: { aws: { partition: 7, timestamp: 1 }, hetzner: { partition: 1 } } })
    await expect(runHostBackup(inventory, state, { checkProvider: 'other' }, archives)).rejects.toThrow('Unknown Restic provider')
  })
})

// A stand-in `restic` that behaves like a repository holding a lock: every
// operation but `unlock` fails while it is there, and `unlock` removes it
// only when no live holder is marked, as Restic leaves a lock it keeps.
function fakeRestic(root: string): { config: string, state: string, calls: () => string[] } {
  const bin = join(root, 'bin')
  const state = join(root, 'state')
  mkdirSync(bin)
  mkdirSync(state)
  writeFileSync(join(bin, 'restic'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_RESTIC_STATE/calls"
case " $* " in
  *" unlock "*) [ -f "$FAKE_RESTIC_STATE/live" ] || rm -f "$FAKE_RESTIC_STATE/lock"; exit 0 ;;
esac
if [ -f "$FAKE_RESTIC_STATE/lock" ]; then
  echo "unable to create lock in backend: repository is already locked by PID 3651452 on fixture by root (UID 0, GID 0)" >&2
  echo "lock was created at 2026-12-18 02:07:39 (76h17m26s ago)" >&2
  echo "the \\\`unlock\\\` command can be used to remove stale locks" >&2
  exit 1
fi
if [ -f "$FAKE_RESTIC_STATE/password" ]; then
  echo "Fatal: wrong password or no key found" >&2
  exit 1
fi
case " $* " in *" snapshots "*) echo '[]' ;; *" check "*) echo "no errors were found" ;; esac
exit 0
`, { mode: 0o700 })
  const config = join(root, 'restic.env')
  writeFileSync(config, `RESTIC_REPOSITORY=${join(root, 'repository')}\nRESTIC_PASSWORD=fixture-only\nFAKE_RESTIC_STATE=${state}\nPATH=${bin}:${process.env.PATH}\n`, { mode: 0o600 })
  const calls = () => readFileSync(join(state, 'calls'), 'utf8').trim().split('\n').map(line => line.replace('--retry-lock 5m ', ''))
  return { config, state, calls }
}

test('removes a stale Restic lock and retries the operation it blocked', async () => {
  await withScratch(join(tmpdir(), 'host-restic-lock-'), async (root) => {
    const { config, state, calls } = fakeRestic(root)
    writeFileSync(join(state, 'lock'), '')
    const archive = new ResticArchive(config, 'hetzner')

    expect(await archive.snapshots()).toEqual([])
    expect(calls()).toEqual(['snapshots --json', 'unlock', 'snapshots --json'])

    writeFileSync(join(state, 'lock'), '')
    const log = join(root, 'check.log')
    await archive.checkPackPartition(6, log)
    expect(calls().slice(3)).toEqual(['--verbose check --read-data-subset=6/7', 'unlock', '--verbose check --read-data-subset=6/7'])
    expect(readFileSync(log, 'utf8')).toContain('no errors were found')
  })
})

test('keeps a lock Restic does not judge stale and names its holder', async () => {
  await withScratch(join(tmpdir(), 'host-restic-live-'), async (root) => {
    const { config, state, calls } = fakeRestic(root)
    writeFileSync(join(state, 'lock'), '')
    writeFileSync(join(state, 'live'), '')

    const failure = new ResticArchive(config, 'hetzner').run('check')
    await expect(failure).rejects.toThrow('hetzner: the repository is locked by a process Restic does not consider stale (unable to create lock in backend: repository is already locked by PID 3651452 on fixture by root (UID 0, GID 0))')
    expect(calls()).toEqual(['check', 'unlock', 'check'])
  })
})

test('reports why Restic failed and leaves locks alone for any other failure', async () => {
  await withScratch(join(tmpdir(), 'host-restic-fatal-'), async (root) => {
    const { config, state, calls } = fakeRestic(root)
    writeFileSync(join(state, 'password'), '')

    await expect(new ResticArchive(config, 'aws').run('check')).rejects.toThrow('restic failed (exit 1): Fatal: wrong password or no key found')
    await expect(new ResticArchive(config, 'aws').checkPackPartition(1, join(root, 'check.log'))).rejects.toThrow('restic failed (exit 1): Fatal: wrong password or no key found')
    expect(calls()).toEqual(['check', '--verbose check --read-data-subset=1/7'])
  })
})
