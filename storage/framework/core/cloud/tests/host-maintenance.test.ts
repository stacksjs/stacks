import type { DeployArchive } from '../src/host-backup/deploy-archives'
import { expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveDeploymentBackups, deploymentBackups } from '../src/host-backup/deploy-archives'
import { withScratch } from '../src/host-backup/io'
import { day, listFailedTemplatedUnits, parseSystemctlShowOutput, parseTemplatedReleaseUnit, releaseCandidates, retireSupersededFailedReleaseUnits, supersededFailedReleaseUnits, tryFileLock } from '../src/host-backup/maintenance'

test('release cleanup preserves current and rollback releases, newer releases and paths used by the host', async () => {
  await withScratch(join(tmpdir(), 'maintenance-site-'), async (site) => {
    const releases = join(site, 'releases')
    mkdirSync(releases)
    mkdirSync(join(site, '.ts-cloud'))
    const now = Date.now()
    const ids = ['aaaaaaa', 'bbbbbbb', 'ccccccc', 'ddddddd', 'eeeeeee', 'fffffff', '1111111']
    for (const [index, id] of ids.entries()) {
      const path = join(releases, id)
      mkdirSync(path)
      const age = new Date(now - (index + 2) * day)
      utimesSync(path, age, age)
    }
    symlinkSync('releases/ccccccc', join(site, 'current'))
    symlinkSync('fffffff', join(releases, '2222222'))
    writeFileSync(join(site, '.ts-cloud/previous-release'), 'ddddddd\n')
    const realSite = realpathSync(site)
    const references = new Set([join(realSite, 'releases/eeeeeee/submount'), join(realSite, 'releases/1111111/bun')])
    expect(releaseCandidates(site, references, now)).toEqual([join(realSite, 'releases/fffffff')])
  })
})

test('release cleanup treats a commit deployed twice like any other release', async () => {
  await withScratch(join(tmpdir(), 'maintenance-redeploy-'), async (site) => {
    const releases = join(site, 'releases')
    mkdirSync(releases)
    mkdirSync(join(site, '.ts-cloud'))
    const now = Date.now()
    // Newest first. ts-cloud names a commit's second copy `<sha>-redeploy`.
    const ids = ['aaaaaaa-redeploy', 'bbbbbbb', 'ccccccc-redeploy', 'ddddddd-redeploy', 'eeeeeee-redeploy', 'fffffff', 'uploads-redeploy']
    for (const [index, id] of ids.entries()) {
      const path = join(releases, id)
      mkdirSync(path)
      const age = new Date(now - (index + 2) * day)
      utimesSync(path, age, age)
    }
    symlinkSync('releases/ccccccc-redeploy', join(site, 'current'))
    writeFileSync(join(site, '.ts-cloud/previous-release'), 'ddddddd-redeploy\n')
    const real = join(realpathSync(site), 'releases')
    // Kept: the live one, the two newest, the rollback target, and a folder
    // that is not a release at all.
    expect(releaseCandidates(site, new Set(), now)).toEqual([join(real, 'eeeeeee-redeploy'), join(real, 'fffffff')])
    expect(releaseCandidates(site, new Set([join(real, 'eeeeeee-redeploy/server')]), now)).toEqual([join(real, 'fffffff')])
  })
})

test.skipIf(!Bun.which('flock'))('retains the same flock inode until the protected work ends', async () => {
  await withScratch(join(tmpdir(), 'maintenance-lock-'), async (root) => {
    const lock = join(root, 'deploy.lock')
    expect(await tryFileLock(lock)).toBeUndefined()
    const release = await tryFileLock(lock, true)
    expect(release).toBeDefined()
    try {
      expect(await tryFileLock(lock)).toBeUndefined()
    }
    finally {
      release?.()
    }
    const next = await tryFileLock(lock)
    expect(next).toBeDefined()
    next?.()
  })
})

test('removes an aged dump only after byte-for-byte restores from both providers and a durable receipt', async () => {
  await withScratch(join(tmpdir(), 'maintenance-backup-'), async (directory) => {
    const files = [10, 11, 12].map(day => join(directory, `2026-11-${day}T12-00-00.postgres.sql`))
    const now = Date.now()
    const aged = new Date(now - 2 * day)
    for (const file of files) {
      writeFileSync(file, 'original backup')
      utimesSync(file, aged, aged)
    }
    const receipts = join(directory, 'receipts')
    const plan = deploymentBackups(directory, new Set(), now)
    expect(plan.removals.map(file => file.path)).toEqual([files[0]])
    const archive = (id: string, corrupt = false): DeployArchive => ({
      run: async (command) => {
        if (command === 'backup')
          return JSON.stringify({ message_type: 'summary', snapshot_id: id })
        if (command === 'cat')
          return JSON.stringify({ paths: files })
        throw new Error(`Unexpected repository command: ${command}`)
      },
      restore: async (_snapshot, path, target) => {
        if (corrupt)
          writeFileSync(target, 'wrong backup')
        else
          copyFileSync(path, target)
      },
    })
    await expect(archiveDeploymentBackups(directory, 'fixture', plan, { aws: archive('aws-id'), hetzner: archive('hetzner-id', true) }, receipts))
      .rejects.toThrow('restore verification failed')
    expect(existsSync(files[0]!)).toBe(true)
    expect(existsSync(join(receipts, 'fixture.jsonl'))).toBe(false)
    await archiveDeploymentBackups(directory, 'fixture', plan, { aws: archive('aws-id'), hetzner: archive('hetzner-id') }, receipts)
    expect(existsSync(files[0]!)).toBe(false)
    expect(files.slice(1).every(file => existsSync(file))).toBe(true)
    const receipt = JSON.parse(readFileSync(join(receipts, 'fixture.jsonl'), 'utf8'))
    expect(receipt).toMatchObject({ path: files[0], snapshot: 'aws-id', replicas: { aws: 'aws-id', hetzner: 'hetzner-id' } })
  })
})

test('retires only disabled MainPID=0 failed units for pruned releases without masking active, enabled, current, retained or unrelated services (stacksjs/stacks#3702)', async () => {
  await withScratch(join(tmpdir(), 'maintenance-systemd-'), async (site) => {
    const releases = join(site, 'releases')
    mkdirSync(releases)
    mkdirSync(join(site, '.ts-cloud'))
    mkdirSync(join(releases, 'live1234'))
    mkdirSync(join(releases, 'prev5678'))
    mkdirSync(join(releases, 'kept9999'))
    symlinkSync('releases/live1234', join(site, 'current'))
    writeFileSync(join(site, '.ts-cloud/previous-release'), 'prev5678\n')
    const realSite = realpathSync(site)

    expect(parseTemplatedReleaseUnit('smakelo-api@1a635ae5.service')).toEqual({
      templateBase: 'smakelo-api',
      releaseId: '1a635ae5',
    })
    expect(parseTemplatedReleaseUnit('rpx-cert-renew-cursio.service')).toBeNull()
    expect(parseTemplatedReleaseUnit('smakelo-api@../escape.service')).toBeNull()

    const units = [
      // Live running release proves smakelo-api is healthy on live1234.
      {
        unit: 'smakelo-api@live1234.service',
        activeState: 'active',
        subState: 'running',
        unitFileState: 'enabled',
        mainPid: 4210,
        workingDirectory: join(realSite, 'releases/live1234'),
      },
      // Superseded pruned releases: disabled, MainPID=0, no matching release directory.
      {
        unit: 'smakelo-api@1a635ae5.service',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'disabled',
        mainPid: 0,
        workingDirectory: join(realSite, 'releases/1a635ae5'),
      },
      {
        unit: 'smakelo-api@288a3c24.service',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'disabled',
        mainPid: 0,
        workingDirectory: join(site, 'releases/288a3c24'),
      },
      // Enabled failed instance must NEVER be masked.
      {
        unit: 'smakelo-api@enabled1.service',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'enabled',
        mainPid: 0,
        workingDirectory: join(realSite, 'releases/enabled1'),
      },
      // Live PID must NEVER be masked.
      {
        unit: 'smakelo-api@withpid1.service',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'disabled',
        mainPid: 9812,
        workingDirectory: join(realSite, 'releases/withpid1'),
      },
      // Retained release directory still on disk must NEVER be masked.
      {
        unit: 'smakelo-api@kept9999.service',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'disabled',
        mainPid: 0,
        workingDirectory: join(realSite, 'releases/kept9999'),
      },
      // Previous rollback target must NEVER be masked even if its directory is missing.
      {
        unit: 'smakelo-api@prev5678.service',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'disabled',
        mainPid: 0,
        workingDirectory: join(realSite, 'releases/prev5678'),
      },
      // Unrelated tenant service must NEVER be masked.
      {
        unit: 'other-api@1a635ae5.service',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'disabled',
        mainPid: 0,
        workingDirectory: '/var/www/other-api/releases/1a635ae5',
      },
      // Non-templated service must NEVER be masked.
      {
        unit: 'rpx-cert-renew-cursio.service',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'disabled',
        mainPid: 0,
        workingDirectory: '/',
      },
    ]

    expect(supersededFailedReleaseUnits(site, units)).toEqual([
      'smakelo-api@1a635ae5.service',
      'smakelo-api@288a3c24.service',
    ])

    // When the live release is NOT running, retire NOTHING so preflight still sees the outage.
    const downUnits = units.map(u => u.unit === 'smakelo-api@live1234.service'
      ? { ...u, activeState: 'failed', subState: 'failed', mainPid: 0 }
      : u)
    expect(supersededFailedReleaseUnits(site, downUnits)).toEqual([])

    // Dry-run planning can preview a release directory queued for pruning, but still never current/previous.
    expect(supersededFailedReleaseUnits(site, units, { prunedReleaseIds: new Set(['kept9999', 'live1234', 'prev5678']) })).toEqual([
      'smakelo-api@1a635ae5.service',
      'smakelo-api@288a3c24.service',
      'smakelo-api@kept9999.service',
    ])
  })
})

test('retireSupersededFailedReleaseUnits parses systemctl show and runs reset-failed only on apply without touching journald', async () => {
  await withScratch(join(tmpdir(), 'maintenance-retire-'), async (site) => {
    const releases = join(site, 'releases')
    mkdirSync(releases)
    mkdirSync(join(releases, 'active01'))
    symlinkSync('releases/active01', join(site, 'current'))
    const realSite = realpathSync(site)

    const invocations: string[][] = []
    const showBlock = (props: Record<string, string>) =>
      Object.entries(props).map(([k, v]) => `${k}=${v}`).join('\n')
    const showOutput = [
      showBlock({
        Id: 'smakelo-api@active01.service',
        ActiveState: 'active',
        SubState: 'running',
        UnitFileState: 'enabled',
        MainPID: '3301',
        WorkingDirectory: join(realSite, 'releases/active01'),
      }),
      showBlock({
        Id: 'smakelo-api@1a635ae5.service',
        ActiveState: 'failed',
        SubState: 'failed',
        UnitFileState: 'disabled',
        MainPID: '0',
        WorkingDirectory: join(realSite, 'releases/1a635ae5'),
      }),
      showBlock({
        Id: 'smakelo-api@b3b76d54.service',
        ActiveState: 'failed',
        SubState: 'failed',
        UnitFileState: 'disabled',
        MainPID: '0',
        WorkingDirectory: join(realSite, 'releases/b3b76d54'),
      }),
      showBlock({
        Id: 'unrelated-api@1a635ae5.service',
        ActiveState: 'failed',
        SubState: 'failed',
        UnitFileState: 'disabled',
        MainPID: '0',
        WorkingDirectory: '/var/www/unrelated-api/releases/1a635ae5',
      }),
    ].join('\n\n')

    expect(parseSystemctlShowOutput(showOutput)).toHaveLength(4)

    const runner = async (args: string[]): Promise<string> => {
      invocations.push(args)
      if (args[1] === 'list-units') {
        return [
          'smakelo-api@1a635ae5.service loaded failed failed api release 1a635ae5',
          'smakelo-api@b3b76d54.service loaded failed failed api release b3b76d54',
          'unrelated-api@1a635ae5.service loaded failed failed api release 1a635ae5',
          'rpx-cert-renew-cursio.service loaded failed failed cert renewal',
        ].join('\n')
      }
      if (args[1] === 'show')
        return showOutput
      if (args[1] === 'reset-failed')
        return ''
      throw new Error(`Unexpected command: ${args.join(' ')}`)
    }

    expect(await listFailedTemplatedUnits(runner)).toEqual([
      'smakelo-api@1a635ae5.service',
      'smakelo-api@b3b76d54.service',
      'unrelated-api@1a635ae5.service',
    ])

    invocations.length = 0
    const dryRun = await retireSupersededFailedReleaseUnits(site, { apply: false, run: runner })
    expect(dryRun).toEqual(['smakelo-api@1a635ae5.service', 'smakelo-api@b3b76d54.service'])
    expect(invocations.some(args => args[1] === 'reset-failed')).toBe(false)

    invocations.length = 0
    const applied = await retireSupersededFailedReleaseUnits(site, { apply: true, run: runner })
    expect(applied).toEqual(['smakelo-api@1a635ae5.service', 'smakelo-api@b3b76d54.service'])
    expect(invocations.filter(args => args[1] === 'reset-failed')).toEqual([
      ['systemctl', 'reset-failed', '--', 'smakelo-api@1a635ae5.service'],
      ['systemctl', 'reset-failed', '--', 'smakelo-api@b3b76d54.service'],
    ])
    expect(invocations.some(args => args[0] === 'journalctl')).toBe(false)
  })
})
