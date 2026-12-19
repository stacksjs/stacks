import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertIsolatedOk, runIsolated, withDisposableDatabase } from '@stacksjs/testing'
import { disposablePostgresUrl } from '@stacksjs/testing/disposable-database'
import EmailListSubscriber from '../../../defaults/app/Models/EmailListSubscriber'
import Subscriber from '../../../defaults/app/Models/Subscriber'
import { defaultListMemberships, emailListsTableSql, emailListSubscribersTableSql, newsletterListIndexes } from '../src/newsletter-tables'
import { sqlHelpers } from '../src/sql-helpers'

/**
 * The newsletter's list tables, created by `buddy migrate` for an app that
 * serves signups without the framework's models (stacksjs/stacks#3543).
 */

const models = join(import.meta.dir, '../../../defaults/app/Models')

/** The columns a model declares: its attributes in snake_case, and the trait columns. */
function modelColumns(file: string): string[] {
  const source = readFileSync(join(models, file), 'utf8')
  const start = source.indexOf('attributes: {')
  const attributes = source.slice(start, source.indexOf('\n  },', start))
  const names = [...attributes.matchAll(/^ {4}(\w+): \{/gm)].map(match => match[1]!.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`))
  return [...names, 'id', 'uuid', 'created_at', 'updated_at']
}

describe('the list tables follow the models', () => {
  test('subscriber and membership models accept complaints while rejecting unknown statuses', async () => {
    for (const model of [Subscriber, EmailListSubscriber]) {
      const rule = model.attributes.status.validation.rule
      expect((await rule.validate('complained')).valid).toBe(true)
      expect((await rule.validate('paused')).valid).toBe(false)
    }
  })

  for (const driver of ['sqlite', 'mysql', 'postgres'] as const) {
    const sql = sqlHelpers(driver)

    test(`${driver}: email_lists has every EmailList column`, () => {
      const ddl = emailListsTableSql(sql)
      expect(ddl).toContain('CREATE TABLE IF NOT EXISTS email_lists')
      for (const column of modelColumns('EmailList.ts'))
        expect(ddl).toMatch(new RegExp(`\\b${column}\\b`))
    })

    test(`${driver}: email_list_subscribers has every EmailListSubscriber column`, () => {
      const ddl = emailListSubscribersTableSql(sql)
      expect(ddl).toContain('CREATE TABLE IF NOT EXISTS email_list_subscribers')
      for (const column of modelColumns('EmailListSubscriber.ts'))
        expect(ddl).toMatch(new RegExp(`\\b${column}\\b`))
    })

    test(`${driver}: yes-or-no columns are booleans, defaulting to yes`, () => {
      const ddl = emailListsTableSql(sql)
      expect(ddl).toContain(`is_public BOOLEAN DEFAULT ${sql.boolTrue}`)
      expect(ddl).toContain(`double_opt_in BOOLEAN DEFAULT ${sql.boolTrue}`)
    })

    test(`${driver}: no foreign keys onto a hand-written subscribers table`, () => {
      expect(emailListSubscribersTableSql(sql)).not.toContain('REFERENCES')
    })
  }

  test('indexes carry the generated migrations\' names, so a model brought in later finds them', () => {
    expect(newsletterListIndexes.email_lists.join('\n')).toContain('email_lists_email_lists_slug_unique ON email_lists (slug)')
    expect(newsletterListIndexes.email_lists.join('\n')).toContain('email_lists_email_lists_uuid_unique ON email_lists (uuid)')
    expect(newsletterListIndexes.email_list_subscribers.join('\n')).toContain('email_list_subscribers_email_list_subscribers_uuid_unique ON email_list_subscribers (uuid)')
  })
})

describe('who joins the default list', () => {
  test('each subscriber, in the state they are in', () => {
    const joined = defaultListMemberships([
      { id: 1, email: 'a@example.com', status: 'subscribed', source: 'homepage', created_at: '2026-01-02 03:04:05' },
      { id: 2, email: 'c@example.com', status: 'unsubscribed', source: 'blog', unsubscribed_at: '2026-03-01 00:00:00' },
      { id: 3, email: 'd@example.com', status: 'bounced' },
      { id: 4, email: 'p@example.com', status: 'pending' },
    ])
    expect(joined).toEqual([
      { subscriberId: 1, status: 'subscribed', source: 'homepage', subscribedAt: '2026-01-02 03:04:05', unsubscribedAt: null },
      { subscriberId: 2, status: 'unsubscribed', source: 'blog', subscribedAt: null, unsubscribedAt: '2026-03-01 00:00:00' },
      { subscriberId: 3, status: 'bounced', source: 'import', subscribedAt: null, unsubscribedAt: null },
      { subscriberId: 4, status: 'pending', source: 'import', subscribedAt: null, unsubscribedAt: null },
    ])
  })

  test('one membership per person, on their oldest row, and an opt-out under any spelling stands', () => {
    const joined = defaultListMemberships([
      { id: 9, email: 'b@example.com', status: 'unsubscribed', unsubscribed_at: '2026-02-01 00:00:00' },
      { id: 2, email: ' B@Example.com ', status: 'subscribed', source: 'blog' },
    ])
    expect(joined).toEqual([{ subscriberId: 2, status: 'unsubscribed', source: 'blog', subscribedAt: null, unsubscribedAt: '2026-02-01 00:00:00' }])
  })

  test('a bounce outranks a subscription', () => {
    const joined = defaultListMemberships([
      { id: 1, email: 'x@example.com', status: 'subscribed' },
      { id: 2, email: 'X@example.com', status: 'bounced' },
    ])
    expect(joined.map(row => row.status)).toEqual(['bounced'])
  })

  test('a state the newsletter does not know is never sent a campaign', () => {
    expect(defaultListMemberships([{ id: 1, email: 'e@example.com', status: 'paused' }])[0]?.status).toBe('unsubscribed')
    expect(defaultListMemberships([{ id: 1, email: 'e@example.com', status: null }])[0]?.status).toBe('unsubscribed')
  })

  test('a row without an address joins nothing', () => {
    expect(defaultListMemberships([{ id: 1, email: '', status: 'subscribed' }, { id: 2, status: 'subscribed' }])).toEqual([])
  })
})

for (const dialect of ['sqlite', 'postgres'] as const) {
  test.skipIf(dialect === 'postgres' && !disposablePostgresUrl())(`${dialect}: an app with hand-written signup tables gets the list tables, and its subscribers`, async () => {
    await withDisposableDatabase(dialect, async (database) => {
      assertIsolatedOk(await runIsolated(join(import.meta.dir, 'fixtures/newsletter-tables.ts'), {
        env: { ...database.env, APP_ENV: 'test' }, envFile: false, preload: [], timeoutMs: 45_000,
      }), 'newsletter tables OK')
    })
  }, 50_000)
}

/**
 * Through the real runner: a project whose own migrations hand-write the two
 * signup tables, as the apps in the issue did, comes out of a migrate with the
 * list tables and its subscriber on the default list.
 */
test('a migrate gives a project with hand-written signup tables the list tables', async () => {
  const project = realpathSync(await mkdtemp(join(tmpdir(), 'stacks-newsletter-migrate-')))
  try {
    await mkdir(join(project, 'config'), { recursive: true })
    await mkdir(join(project, 'database/migrations'), { recursive: true })
    await writeFile(join(project, 'bunfig.toml'), '# no preload\n')
    await writeFile(join(project, 'config/database.ts'), `export default { default: 'sqlite', connections: { sqlite: { database: 'database/app.sqlite', prefix: '' } } }\n`)
    await writeFile(join(project, 'database/migrations/0000000001-create-subscribers-table.sql'), 'CREATE TABLE IF NOT EXISTS "subscribers" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "uuid" TEXT, "email" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT \'subscribed\', "source" TEXT, "unsubscribed_at" TEXT, "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TEXT);\n')
    await writeFile(join(project, 'database/migrations/0000000002-create-subscriber_emails-table.sql'), 'CREATE TABLE IF NOT EXISTS "subscriber_emails" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "email" TEXT, "source" TEXT, "subscriber_id" INTEGER, "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TEXT);\n')
    await writeFile(join(project, 'database/migrations/0000000003-seed-subscriber.sql'), 'INSERT INTO "subscribers" ("uuid", "email", "status", "source") VALUES (\'u-1\', \'early@example.com\', \'subscribed\', \'homepage\');\n')

    const env: Record<string, string | undefined> = { ...process.env, APP_ENV: 'local', DB_CONNECTION: 'sqlite' }
    delete env.DB_DATABASE_PATH
    delete env.DB_MIGRATIONS_PATH
    delete env.DB_SNAPSHOT_PATH
    const child = Bun.spawn([process.execPath, `--config=${join(project, 'bunfig.toml')}`, '--no-env-file', join(import.meta.dir, 'fixtures/migrate-configured-database.ts')], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    const line = stdout.trim().split('\n').reverse().find(candidate => candidate.startsWith('{'))
    if (code !== 0 || !line)
      throw new Error(`fixture exited ${code}\n${stdout}\n${stderr}`)
    expect(JSON.parse(line).ok).toBe(true)

    const db = new Database(join(project, 'database/app.sqlite'))
    try {
      const joined = db.query(`SELECT s.email, m.status, l.slug FROM email_list_subscribers m JOIN subscribers s ON s.id = m.subscriber_id JOIN email_lists l ON l.id = m.email_list_id`).all()
      expect(joined).toEqual([{ email: 'early@example.com', status: 'subscribed', slug: 'default' }])
    }
    finally {
      db.close()
    }
  }
  finally {
    await rm(project, { recursive: true, force: true })
  }
}, 60_000)
