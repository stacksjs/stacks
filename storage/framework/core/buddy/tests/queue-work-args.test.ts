import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { cli } from '@stacksjs/cli'
import { isMissingQueueTableError, queue } from '../src/commands/queue'
import { commandOwnsShortQuiet, normalizeShortOptionEquals, registerGlobalOptions } from '../src/global-options'

const cliEntry = resolve(import.meta.dir, '../src/cli.ts')
const repoRoot = resolve(import.meta.dir, '../../../../..')

function createQueueFixtureProject(markerPath: string): { root: string, dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'stacks-queue-work-3531-'))
  const dbDir = join(root, 'database')
  const jobsDir = join(root, 'app', 'Jobs')
  const frameworkDir = join(root, 'storage', 'framework')
  mkdirSync(dbDir, { recursive: true })
  mkdirSync(jobsDir, { recursive: true })
  mkdirSync(frameworkDir, { recursive: true })

  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'queue-work-fixture-3531',
    private: true,
    dependencies: { stacks: '^0.75.0' },
  }))
  symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'))
  symlinkSync(join(repoRoot, 'config'), join(root, 'config'))
  symlinkSync(join(repoRoot, 'storage', 'framework', 'core'), join(frameworkDir, 'core'))
  symlinkSync(join(repoRoot, 'storage', 'framework', 'defaults'), join(frameworkDir, 'defaults'))

  const dbPath = join(dbDir, 'stacks.sqlite')
  const sqlite = new Database(dbPath)
  sqlite.exec(`
    CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue TEXT NOT NULL,
      payload TEXT NOT NULL,
      attempts INTEGER DEFAULT 0,
      reserved_at INTEGER,
      available_at INTEGER NOT NULL,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE failed_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT,
      connection TEXT,
      queue TEXT,
      payload TEXT,
      exception TEXT,
      attempts INTEGER,
      max_attempts INTEGER,
      duration_ms INTEGER,
      failed_at TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE queue_circuit_state (
      queue_name TEXT PRIMARY KEY,
      failure_count INTEGER DEFAULT 0,
      success_count INTEGER DEFAULT 0,
      window_start TEXT,
      paused_at TEXT,
      resume_at TEXT
    );
  `)

  const now = Math.floor(Date.now() / 1000)
  const targetPayload = JSON.stringify({
    envelopeVersion: 1,
    jobName: 'RecordRefundJob',
    payload: { refundId: 'rf_3531', markerPath },
    options: { queue: 'delivery-refunds' },
  })
  const otherPayload = JSON.stringify({
    envelopeVersion: 1,
    jobName: 'RecordRefundJob',
    payload: { refundId: 'rf_other', markerPath },
    options: { queue: 'other-queue' },
  })
  sqlite.query('INSERT INTO jobs (queue, payload, attempts, available_at) VALUES (?, ?, 0, ?)').run('delivery-refunds', targetPayload, now - 5)
  sqlite.query('INSERT INTO jobs (queue, payload, attempts, available_at) VALUES (?, ?, 0, ?)').run('other-queue', otherPayload, now - 5)
  sqlite.close()

  writeFileSync(
    join(jobsDir, 'RecordRefundJob.ts'),
    `import { appendFileSync } from 'node:fs'
export default {
  name: 'RecordRefundJob',
  queue: 'delivery-refunds',
  async handle(payload: { refundId: string, markerPath: string }) {
    appendFileSync(payload.markerPath, payload.refundId + '\\n')
  },
}
`,
  )

  return { root, dbPath }
}

describe('buddy queue:work --queue argument forwarding (#3531)', () => {
  it('parses whitespace and equals forms identically for --queue and -q', () => {
    expect(commandOwnsShortQuiet('queue:work')).toBe(true)
    expect(commandOwnsShortQuiet('queue:failed')).toBe(true)
    expect(commandOwnsShortQuiet('make:job')).toBe(true)
    expect(commandOwnsShortQuiet('dns')).toBe(true)
    expect(commandOwnsShortQuiet('db:backups')).toBe(false)

    const cases: Array<{ argv: string[], expected: string | boolean }> = [
      { argv: ['queue:work', '--queue', 'delivery-refunds'], expected: 'delivery-refunds' },
      { argv: ['queue:work', '--queue=delivery-refunds'], expected: 'delivery-refunds' },
      { argv: ['queue:work', '-q', 'delivery-refunds'], expected: 'delivery-refunds' },
      { argv: ['queue:work', '-q=delivery-refunds'], expected: 'delivery-refunds' },
      { argv: ['queue:work', '--queue'], expected: true },
      { argv: ['queue:work', '-q'], expected: true },
      { argv: ['queue:work', '--queue='], expected: '' },
      { argv: ['queue:work', '-q='], expected: '' },
      { argv: ['queue:work'], expected: false },
    ]

    for (const { argv, expected } of cases) {
      let captured: Record<string, unknown> | undefined
      const buddy = cli('buddy')
      registerGlobalOptions(buddy, { quietShort: false })
      queue(buddy)
      const workCommand = buddy.commands.find(command => command.rawName === 'queue:work')!
      workCommand.action((options: Record<string, unknown>) => {
        captured = options
      })

      const normalized = normalizeShortOptionEquals(['bun', 'buddy', ...argv], ['q'])
      buddy.parse(normalized, { run: true })
      expect(captured?.queue).toBe(expected)
    }
  })

  it('reports a validation error and exits non-zero when --queue or -q has no value', async () => {
    const env = {
      ...process.env,
      APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      DB_CONNECTION: 'sqlite',
      QUEUE_DRIVER: 'database',
    }

    for (const flagArgs of [['--queue'], ['-q'], ['--queue='], ['-q=']]) {
      const child = Bun.spawn([process.execPath, '--conditions=development', cliEntry, 'queue:work', ...flagArgs], {
        cwd: repoRoot,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(exitCode).not.toBe(0)
      expect(`${stdout}\n${stderr}`).toContain('--queue requires a value')
    }
  }, 30000)

  it('forwards whitespace and equals --queue/-q values through Buddy and processes only the requested queue', async () => {
    const variants = [
      ['--queue', 'delivery-refunds'],
      ['--queue=delivery-refunds'],
      ['-q', 'delivery-refunds'],
      ['-q=delivery-refunds'],
    ]

    for (const flagArgs of variants) {
      const markerPath = join(tmpdir(), `stacks-3531-marker-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
      const { root, dbPath } = createQueueFixtureProject(markerPath)

      const child = Bun.spawn([process.execPath, '--conditions=development', cliEntry, 'queue:work', ...flagArgs], {
        cwd: root,
        env: {
          ...process.env,
          APP_ENV: 'test',
          APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
          DB_CONNECTION: 'sqlite',
          DB_DATABASE_PATH: dbPath,
          QUEUE_DRIVER: 'database',
          STACKS_QUEUE_SHUTDOWN_GRACE_MS: '2000',
          NODE_PATH: join(repoRoot, 'node_modules'),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })

      try {
        const deadline = Date.now() + 15000
        while (Date.now() < deadline && !existsSync(markerPath)) {
          if (child.exitCode !== null)
            break
          await Bun.sleep(100)
        }

        const processed = existsSync(markerPath) ? readFileSync(markerPath, 'utf8') : ''
        child.kill('SIGTERM')
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])

        expect(processed, `Variant ${flagArgs.join(' ')} output:\n${stdout}\n${stderr}`).toContain('rf_3531')
        expect(processed).not.toContain('rf_other')

        const verifyDb = new Database(dbPath)
        const remaining = verifyDb.query('SELECT queue FROM jobs').all() as Array<{ queue: string }>
        verifyDb.close()
        expect(remaining.map(r => r.queue)).toEqual(['other-queue'])
      }
      finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL')
          await child.exited
        }
        rmSync(markerPath, { force: true })
        rmSync(root, { recursive: true, force: true })
      }
    }
  }, 60000)

  it('works through its queue and ends by itself with --stop-when-empty', async () => {
    const markerPath = join(tmpdir(), `stacks-empty-marker-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
    const { root, dbPath } = createQueueFixtureProject(markerPath)
    const child = Bun.spawn([process.execPath, '--conditions=development', cliEntry, 'queue:work', '--queue=delivery-refunds', '--stop-when-empty'], {
      cwd: root,
      env: {
        ...process.env,
        APP_ENV: 'test',
        APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        DB_CONNECTION: 'sqlite',
        DB_DATABASE_PATH: dbPath,
        QUEUE_DRIVER: 'database',
        NODE_PATH: join(repoRoot, 'node_modules'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(readFileSync(markerPath, 'utf8').trim()).toBe('rf_3531')
      const verifyDb = new Database(dbPath)
      const remaining = verifyDb.query('SELECT queue FROM jobs').all() as Array<{ queue: string }>
      verifyDb.close()
      expect(remaining).toEqual([{ queue: 'other-queue' }])
    }
    finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL')
        await child.exited
      }
      rmSync(markerPath, { force: true })
      rmSync(root, { recursive: true, force: true })
    }
  }, 30000)

  // What `QueueSupervisor` starts, with every limit it can set. The command
  // refused these flags, so no supervised worker ever got as far as a job.
  it('takes a connection and limits, and exits by itself once it reaches one', async () => {
    const markerPath = join(tmpdir(), `stacks-limits-marker-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
    const { root, dbPath } = createQueueFixtureProject(markerPath)
    const sqlite = new Database(dbPath)
    sqlite.run(`INSERT INTO jobs (queue, payload, attempts, available_at) SELECT queue, replace(payload, 'rf_3531', 'rf_second'), 0, available_at FROM jobs WHERE queue = 'delivery-refunds'`)
    sqlite.close()
    const child = Bun.spawn([process.execPath, '--conditions=development', cliEntry, 'queue:work', '--queue=delivery-refunds', '--connection=database', '--max-jobs=1', '--memory=4096', '--max-time=20'], {
      cwd: root,
      env: {
        ...process.env,
        APP_ENV: 'test',
        APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        DB_CONNECTION: 'sqlite',
        DB_DATABASE_PATH: dbPath,
        // Not the connection asked for: without the flag it would find no jobs.
        QUEUE_DRIVER: 'memory',
        NODE_PATH: join(repoRoot, 'node_modules'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(readFileSync(markerPath, 'utf8').trim()).toBe('rf_3531')
      const verifyDb = new Database(dbPath)
      const remaining = verifyDb.query('SELECT reserved_at FROM jobs WHERE queue = ?').all('delivery-refunds') as Array<{ reserved_at: number | null }>
      verifyDb.close()
      expect(remaining).toEqual([{ reserved_at: null }])
    }
    finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL')
        await child.exited
      }
      rmSync(markerPath, { force: true })
      rmSync(root, { recursive: true, force: true })
    }
  }, 30000)

  it('detects missing queue table errors across SQLite, PostgreSQL, and MySQL', () => {
    expect(isMissingQueueTableError(new Error('SQLiteError: no such table: job_batches'))).toBe(true)
    expect(isMissingQueueTableError(new Error('SQLiteError: no such table: failed_jobs'))).toBe(true)
    expect(isMissingQueueTableError(new Error('relation "public.job_batches" does not exist'))).toBe(true)
    expect(isMissingQueueTableError(new Error("Table 'app.jobs' doesn't exist"))).toBe(true)
    expect(isMissingQueueTableError(new Error('SQLiteError: no such table: users'))).toBe(false)
    expect(isMissingQueueTableError(new Error('connection refused'))).toBe(false)
  })
})
