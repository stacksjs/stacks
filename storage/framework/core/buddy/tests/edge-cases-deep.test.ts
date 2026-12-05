import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compareRowCounts,
  DumpRowCounter,
  isPostgresTableName,
  readBackupManifest,
} from '../src/backup-manifest'
import {
  checkDocsLinks,
  detectGitHubRepoSlug,
  extractLinks,
  isFileCaseExact,
  isSkippableLink,
  resolveCandidates,
  selfRepoPath,
} from '../src/commands/docs/links'
import {
  relativeScaffoldPath,
  scaffoldController,
  scaffoldEnum,
  scaffoldEvent,
  scaffoldException,
  scaffoldListener,
  scaffoldObserver,
  scaffoldTest,
} from '../src/make-scaffolds'
import { laravelFilenameToStacks, parseLaravelMigration } from '../src/migrators/laravel/migrations'
import {
  chooseInstaller,
  installWithRetry,
  isDanglingLink,
  isUnvendorInstaller,
  rewriteSurvivingFrameworkManifests,
} from '../src/unvendor-rewrite'
import { pruneVendoredCoreFromWorkflow } from '../src/workflow-prune'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('docs links checker edge cases', () => {
  it('handles nested ~~~ inside ``` fences, multi-backtick code spans, HTML comments, and link titles', () => {
    const md = [
      'Line 1 [valid](/guide/intro "Intro Title")',
      '```md',
      '~~~',
      '[inside-nested-fence](/broken-1)',
      '~~~',
      '[still-inside-fence](/broken-2)',
      '```',
      'Inline ``[multi-backtick `code`](/broken-3)`` and `[single](/broken-4)`',
      '<!--',
      '[commented](/broken-5)',
      '-->',
      'Real [after-comment](./sibling.md)',
    ].join('\n')

    const links = extractLinks(md)
    expect(links).toEqual([
      { target: '/guide/intro', line: 1 },
      { target: './sibling.md', line: 12 },
    ])
  })

  it('classifies skippable links, selfRepoPath, and GitHub slugs accurately', () => {
    expect(isSkippableLink('')).toBe(true)
    expect(isSkippableLink('#section')).toBe(true)
    expect(isSkippableLink('mailto:hi@example.com')).toBe(true)
    expect(isSkippableLink('//cdn.example.com/a.js')).toBe(true)
    expect(isSkippableLink('{{ url }}')).toBe(true)
    expect(isSkippableLink('/docs/<slug>')).toBe(true)
    expect(isSkippableLink('/docs/guide')).toBe(false)

    expect(selfRepoPath('https://github.com/stacksjs/stacks/blob/main/docs/index.md#L10?plain=1')).toBe('docs/index.md')
    expect(selfRepoPath('https://github.com/other/repo/blob/main/README.md')).toBeNull()
    expect(selfRepoPath('https://github.com/stacksjs/stacks/issues/1')).toBeNull()

    const root = makeTempDir('slug-')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ repository: { url: 'git+https://github.com/Acme/App.git' } }))
    expect(detectGitHubRepoSlug(root)).toBe('Acme/App')
  })

  it('enforces case-exact path matching and supports ..filename inside docsRoot', () => {
    const root = makeTempDir('docs-links-')
    const docs = join(root, 'docs')
    mkdirSync(join(docs, 'guide'), { recursive: true })
    mkdirSync(join(docs, 'public/images'), { recursive: true })
    writeFileSync(join(docs, 'guide/intro.md'), '# Intro\n')
    writeFileSync(join(docs, '..notes.md'), '# Notes\n')
    writeFileSync(join(docs, 'public/images/logo.png'), 'png')
    writeFileSync(join(docs, 'index.md'), [
      '[ok](/guide/intro)',
      '[notes](/..notes.md)',
      '[img](/images/logo.png)',
      '[wrong-case](/Guide/intro)',
      '[missing](/guide/nope)',
    ].join('\n'))

    expect(isFileCaseExact(join(docs, '..notes.md'), docs)).toBe(true)
    expect(isFileCaseExact(join(docs, 'guide/intro.md'), docs)).toBe(true)
    expect(isFileCaseExact(join(docs, 'Guide/intro.md'), docs)).toBe(false)
    expect(resolveCandidates('/images/logo.png#hash?v=1', docs, docs)).toContain(join(docs, 'public/images/logo.png'))

    const broken = checkDocsLinks(docs, root)
    expect(broken.map(b => b.target)).toEqual(['/Guide/intro', '/guide/nope'])
  })
})

describe('backup-manifest edge cases', () => {
  it('counts Postgres CRLF dumps across arbitrary byte chunks and rejects truncated COPY blocks', () => {
    const dump = [
      'COPY public.users (id, name) FROM stdin;',
      '1\tAlice',
      '2\tBob',
      '\\.',
      'COPY "toString" (id) FROM stdin;',
      '10',
      '\\.',
      '',
    ].join('\r\n')

    const bytes = Buffer.from(dump, 'utf8')
    const counter = new DumpRowCounter('postgres')
    // Push 3 bytes at a time to stress line reassembly across chunk boundaries
    for (let i = 0; i < bytes.length; i += 3)
      counter.push(bytes.subarray(i, i + 3))

    expect(counter.end()).toEqual({ 'public.users': 2, '"toString"': 1 })

    const truncated = new DumpRowCounter('postgres')
    truncated.push(Buffer.from('COPY public.orders (id) FROM stdin;\r\n1\r\n'))
    expect(() => truncated.end()).toThrow('cut short')
  })

  it('counts MySQL INSERT tuples with escaped quotes, nested parens, CRLF, and prototype table names', () => {
    const dump = [
      'CREATE TABLE `empty_tbl` (`id` int);',
      'CREATE TABLE `constructor` (`id` int);',
      'INSERT INTO `users` VALUES (1,\'O\\\'Brien (admin)\'),(2,\'it\'\'s (ok)\'),(3,CONCAT(\'a\',\'b\'));',
      'INSERT INTO `constructor` VALUES (1);',
      '',
    ].join('\r\n')

    const counter = new DumpRowCounter('mysql')
    counter.push(Buffer.from(dump, 'utf8'))
    expect(counter.end()).toEqual({ empty_tbl: 0, constructor: 1, users: 3 })
  })

  it('validates Postgres names, manifest schemas, and Object.prototype keys in compareRowCounts', async () => {
    expect(isPostgresTableName('public.users')).toBe(true)
    expect(isPostgresTableName('"my ""quoted""".tbl')).toBe(true)
    expect(isPostgresTableName('users; DROP TABLE x')).toBe(false)
    expect(isPostgresTableName('')).toBe(false)

    const dir = makeTempDir('manifest-')
    const dump = join(dir, 'db.sql')
    expect(await readBackupManifest(dump)).toBeNull()

    const sha = 'a'.repeat(64)
    // Array for tables must be rejected
    writeFileSync(`${dump}.json`, JSON.stringify({ version: 1, sha256: sha, bytes: 10, tables: [1, 2] }))
    await expect(readBackupManifest(dump)).rejects.toThrow('not a backup manifest')

    // Negative bytes must be rejected
    writeFileSync(`${dump}.json`, JSON.stringify({ version: 1, sha256: sha, bytes: -5, tables: { users: 1 } }))
    await expect(readBackupManifest(dump)).rejects.toThrow('not a backup manifest')

    // Valid manifest loads cleanly
    writeFileSync(`${dump}.json`, JSON.stringify({ version: 1, sha256: sha, bytes: 0, tables: { users: 2 } }))
    const ok = await readBackupManifest(dump)
    expect(ok?.tables).toEqual({ users: 2 })

    // compareRowCounts must not treat Object.prototype keys as existing tables
    const diffs = compareRowCounts({ toString: 3, users: 2 }, { users: 2, constructor: 1 })
    expect(diffs).toEqual([
      'toString: 3 rows in the backup, and no such table after the restore.',
      'constructor: not in the backup, and 1 rows after the restore.',
    ])
  })
})

describe('make-scaffolds edge cases', () => {
  it('rejects path traversal, empty names, non-integer HTTP statuses, and invalid enum backed types', () => {
    const cwd = makeTempDir('scaffolds-')

    expect(() => scaffoldEvent('../Escape', { cwd })).toThrow('Invalid scaffold name')
    expect(() => scaffoldEvent('Billing/../../Escape', { cwd })).toThrow('Invalid scaffold name')
    expect(() => scaffoldEvent('   ', { cwd })).toThrow('Invalid scaffold name')
    expect(() => scaffoldEvent('---', { cwd })).toThrow('Invalid scaffold name')

    expect(() => scaffoldException('BadStatus', { cwd, status: '404abc' })).toThrow('Invalid HTTP status code')
    expect(() => scaffoldException('BadFloat', { cwd, status: '404.5' })).toThrow('Invalid HTTP status code')
    expect(() => scaffoldException('TooLow', { cwd, status: 99 })).toThrow('Invalid HTTP status code')
    expect(() => scaffoldException('TooHigh', { cwd, status: 600 })).toThrow('Invalid HTTP status code')
    expect(() => scaffoldEnum('BadEnum', { cwd, backed: 'boolean' })).toThrow('Invalid --backed type')

    const ex = scaffoldException('PaymentRequired', { cwd, status: '402', dryRun: true })
    expect(ex.written).toBe(false)
    expect(ex.content).toContain('402')

    const ev = scaffoldEvent('Billing/OrderPaidEvent', { cwd })
    expect(ev.written).toBe(true)
    expect(relativeScaffoldPath(ev.path, cwd)).toBe('app/Events/Billing/OrderPaidEvent.ts')
    expect(() => scaffoldEvent('Billing/OrderPaidEvent', { cwd })).toThrow('already exists')
    expect(scaffoldEvent('Billing/OrderPaidEvent', { cwd, force: true }).written).toBe(true)

    expect(scaffoldListener('SendReceipt', { cwd, queued: true, dryRun: true }).content).toContain('shouldQueue: true')
    expect(scaffoldController('Orders', { cwd, api: true, dryRun: true }).content).toContain('async destroy')
    expect(scaffoldController('Posts', { cwd, resource: true, dryRun: true }).content).toContain('async edit')
    expect(scaffoldObserver('UserObserver', { cwd, dryRun: true }).content).toContain('User')
    expect(scaffoldTest('Checkout', { cwd, unit: true, dryRun: true }).path).toContain('/tests/unit/Checkout.test.ts')
    expect(scaffoldEnum('OrderStatus', { cwd, backed: 'int', dryRun: true }).content).toContain('Active = 1')
  })
})

describe('laravel migration parser edge cases', () => {
  it('handles quoted defaults with apostrophes, nested DB::raw parens, and Object.prototype method names', () => {
    const php = `<?php
Schema::create('accounts', function (Blueprint $table) {
    $table->id();
    $table->string('owner')->default("O'Brien")->unique();
    $table->string('note')->default('it\\'s ok')->nullable();
    $table->timestamp('synced_at')->default(DB::raw('CURRENT_TIMESTAMP'));
    $table->toString('not_a_real_type');
    $table->constructor('also_not_a_type');
    $table->index(['owner', 'synced_at']);
    $table->timestamps();
    $table->softDeletes();
    $table->rememberToken();
});`

    const parsed = parseLaravelMigration(php)
    expect(parsed).not.toBeNull()
    expect(parsed!.table).toBe('accounts')
    expect(parsed!.sql).toContain("owner TEXT NOT NULL DEFAULT 'O''Brien'")
    expect(parsed!.sql).toContain("note TEXT DEFAULT 'it''s ok'")
    expect(parsed!.sql).toContain("synced_at DATETIME NOT NULL DEFAULT DB::raw('CURRENT_TIMESTAMP')")
    expect(parsed!.sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS accounts_owner_unique ON accounts(owner);')
    expect(parsed!.sql).toContain('CREATE INDEX IF NOT EXISTS accounts_owner_synced_at_index ON accounts(owner, synced_at);')
    expect(parsed!.sql).not.toContain('function toString')
    expect(parsed!.skipped).toContain("$table->toString('not_a_real_type');")
    expect(parsed!.skipped).toContain("$table->constructor('also_not_a_type');")

    expect(parseLaravelMigration('<?php Schema::dropIfExists("accounts");')).toBeNull()
    expect(laravelFilenameToStacks('2026_01_01_000000_create_accounts_table.php', 7, 'accounts')).toBe('0000000007-create-accounts-table.sql')
    expect(laravelFilenameToStacks('2026_01_02_000000_add_bio_to_accounts.php', 8, 'accounts')).toBe('0000000008-alter-accounts-migration.sql')
  })
})

describe('unvendor-rewrite and workflow-prune edge cases', () => {
  it('rewrites surviving workspace ranges, skips malformed manifests, normalizes paths, and detects dangling symlinks', async () => {
    const root = makeTempDir('unvendor-')
    const appDir = join(root, 'storage/framework/server')
    const badDir = join(root, 'storage/framework/broken')
    mkdirSync(appDir, { recursive: true })
    mkdirSync(badDir, { recursive: true })
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({
      name: '@stacksjs/server-runtime',
      dependencies: { '@stacksjs/router': 'workspace:*', other: '^1.0.0' },
    }))
    writeFileSync(join(badDir, 'package.json'), '{ malformed json')

    // Trailing slash on cwd must still produce clean relative path
    const res = await rewriteSurvivingFrameworkManifests(`${root}/`, new Set(['@stacksjs/router']), '^0.80.0')
    expect(res).toEqual({ files: ['storage/framework/server/package.json'], ranges: 1 })
    expect(JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).dependencies['@stacksjs/router']).toBe('^0.80.0')

    // Dangling vs valid symlink
    const target = join(root, 'target.txt')
    const liveLink = join(root, 'live-link')
    const deadLink = join(root, 'dead-link')
    writeFileSync(target, 'hi')
    symlinkSync(target, liveLink)
    symlinkSync(join(root, 'does-not-exist'), deadLink)
    expect(isDanglingLink(deadLink)).toBe(true)
    expect(isDanglingLink(liveLink)).toBe(false)
    expect(isDanglingLink(target)).toBe(false)
    expect(isDanglingLink(join(root, 'missing'))).toBe(false)

    // Installer helpers & retry loop
    expect(isUnvendorInstaller('bun')).toBe(true)
    expect(isUnvendorInstaller('npm')).toBe(false)
    expect(chooseInstaller(root, 'bun')).toEqual(['bun', 'install'])
    writeFileSync(join(root, 'bunfig.toml'), 'linker = "hoisted"\n')
    expect(chooseInstaller(root, 'pantry')).toEqual(['pantry', 'install', '--linker', 'hoisted'])

    let calls = 0
    const sleeps: number[] = []
    const code = await installWithRetry(async () => (++calls < 3 ? 1 : 0), {
      delaysMs: [10, 20, 30],
      sleep: async (ms) => { sleeps.push(ms) },
    })
    expect(code).toBe(0)
    expect(calls).toBe(3)
    expect(sleeps).toEqual([10, 20])
  })

  it('prunes core-only jobs, removes core steps from mixed jobs, repairs needs, and preserves comments', () => {
    const yaml = [
      'name: CI',
      'jobs:',
      '  core-only:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: bun install',
      '      - run: bun test storage/framework/core/actions/tests',
      '  mixed:',
      '    runs-on: ubuntu-latest',
      '    needs: [core-only, app-lint]',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      # mentions storage/framework/core in comment only',
      '      - run: bun run docs:links:check',
      '      - run: bun test tests/',
      '  downstream:',
      '    needs: core-only',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo ok',
    ].join('\n')

    const pruned = pruneVendoredCoreFromWorkflow(yaml)
    expect(pruned.removedJobs).toEqual(['core-only'])
    expect(pruned.removedSteps).toBe(1)
    expect(pruned.yaml).not.toContain('core-only:')
    expect(pruned.yaml).toContain('needs: [app-lint]')
    expect(pruned.yaml).not.toContain('needs: core-only')
    expect(pruned.yaml).toContain('bun test tests/')
    expect(pruned.yaml).not.toContain('docs:links:check')
  })
})
