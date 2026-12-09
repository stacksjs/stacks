import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { publicationEnvironment } from '../../storage/framework/core/actions/tests/helpers/publication-environment'
import { frameworkBuildTargets } from './build-framework'

// Build types/payments/orm explicitly before running this installed boundary.
// This gate packs their real artifacts, or uses supplied publication archives.
// It never builds or substitutes declarations.
const checkout = resolve(import.meta.dir, '../..')
const compilerOptions = { target: 'ESNext', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: false, paths: {}, types: [], noEmit: true }
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

interface Candidate {
  manifest: { name: string, version: string, dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }
  bytes: Uint8Array<ArrayBuffer>
  files: Map<string, File>
  fileHashes: Map<string, string>
  payloadPaths: string[]
}

async function computeFileHashes(files: Map<string, File>): Promise<{ fileHashes: Map<string, string>, payloadPaths: string[] }> {
  const fileHashes = new Map<string, string>()
  const payloadPaths: string[] = []
  for (const [name, file] of files) {
    fileHashes.set(name, hash(new Uint8Array(await file.arrayBuffer())))
    payloadPaths.push(name.slice('package/'.length))
  }
  payloadPaths.sort()
  return { fileHashes, payloadPaths }
}

// Cache public npm metadata GETs in-process across concurrent fixtures so
// shared host/SDK packages (typescript, @types/bun, stripe, meilisearch) are
// fetched once instead of 6+ times per test run.
const publicMetadataCache = new Map<string, Promise<{ status: number, bytes: Uint8Array<ArrayBuffer>, sha256: string }>>()

// Only prepublication checks use this owned provider. It serves unchanged,
// normally packed candidates, while unrelated dependencies retain public
// metadata and tarball URLs. External publication archives use public npm.
function candidateRegistry(candidates: Candidate[], requests: Array<Record<string, unknown>>) {
  const candidateByName = new Map<string, { candidate: Candidate, index: number }>(
    candidates.map((candidate, index) => [candidate.manifest.name, { candidate, index }] as const),
  )
  const archiveRoutes = new Map<string, Candidate>(candidates.map((candidate, index) => [`/archives/${index}.tgz`, candidate] as const))
  const pending = new Set<AbortController>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    const record: Record<string, unknown> = { method: request.method, path }
    requests.push(record)
    if (request.method !== 'GET') return new Response(null, { status: 405 })
    const matched = candidateByName.get(decodeURIComponent(path.slice(1)))
    if (matched) {
      const { candidate, index } = matched
      record.kind = 'candidate-metadata'
      return Response.json({ name: candidate.manifest.name, 'dist-tags': { latest: candidate.manifest.version }, versions: {
        [candidate.manifest.version]: { ...candidate.manifest, dist: {
          tarball: new URL(`/archives/${index}.tgz`, request.url).href,
          shasum: createHash('sha1').update(candidate.bytes).digest('hex'),
          integrity: `sha512-${createHash('sha512').update(candidate.bytes).digest('base64')}`,
        } },
      } }, { headers: { 'cache-control': 'no-store' } })
    }
    const candidate = archiveRoutes.get(path)
    if (candidate) {
      Object.assign(record, { kind: 'candidate-archive', package: candidate.manifest.name, sha256: hash(candidate.bytes) })
      return new Response(candidate.bytes, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } })
    }
    let cached = publicMetadataCache.get(path)
    if (!cached) {
      const controller = new AbortController()
      pending.add(controller)
      const timer = setTimeout(() => controller.abort(), 60_000)
      cached = (async () => {
        try {
          // Never forward incoming headers, credentials or query strings.
          const upstream = new URL('https://registry.npmjs.org')
          upstream.pathname = path
          const response = await fetch(upstream, { signal: controller.signal, credentials: 'omit', redirect: 'error', headers: { accept: 'application/vnd.npm.install-v1+json, application/json' } })
          const bytes = new Uint8Array(await response.arrayBuffer())
          return { status: response.status, bytes, sha256: hash(bytes) }
        }
        finally {
          clearTimeout(timer)
          pending.delete(controller)
        }
      })()
      publicMetadataCache.set(path, cached)
      cached.catch(() => { publicMetadataCache.delete(path) })
    }
    try {
      const resolved = await cached
      Object.assign(record, { kind: 'public-metadata', status: resolved.status, sha256: resolved.sha256 })
      return new Response(resolved.bytes, { status: resolved.status, headers: { 'content-type': 'application/json' } })
    }
    catch (error) {
      Object.assign(record, { kind: 'public-metadata', status: 502, error: error instanceof Error ? error.name : 'FetchFailure' })
      return new Response('Public metadata request failed', { status: 502 })
    }
  },
})
return {
  url: server.url.href,
  async stop() {
    for (const controller of pending) controller.abort()
    await server.stop(true)
  },
}
}
const fixtures = [
  {
    directory: 'auth', name: '@stacksjs/auth', sdks: [], declaration: 'oauth-protected-resource.d.ts',
    runtime: `import { oauthProtectedResourceMetadata } from '@stacksjs/auth/oauth-protected-resource.js'
const result = oauthProtectedResourceMetadata({ resource: 'https://resource.example', authorizationServers: ['https://auth.example'], scopesSupported: ['profile'] })
if (result.resource !== 'https://resource.example' || result.scopes_supported?.[0] !== 'profile') throw new Error('Published OAuth metadata is not executable')`,
    prefix: `import { oauthProtectedResourceMetadata } from '@stacksjs/auth/oauth-protected-resource.js'
const metadata = oauthProtectedResourceMetadata({ resource: 'https://resource.example', authorizationServers: ['https://auth.example'] })
type IsAny<T> = 0 extends (1 & T) ? true : false;`,
    positive: `const resource: string = metadata.resource;
const servers: string[] = metadata.authorization_servers;
const bearer: string[] = metadata.bearer_methods_supported;
const scopes: string[] | undefined = metadata.scopes_supported;
const documentation: string | undefined = metadata.resource_documentation;
const safeResult: false = null as unknown as IsAny<typeof metadata>;
const safeResource: false = null as unknown as IsAny<typeof metadata.resource>;
const safeScopes: false = null as unknown as IsAny<typeof metadata.scopes_supported>;`,
    negatives: [
      { code: 2322, text: 'const wrong: number = metadata.resource' },
      { code: 2322, text: 'const wrong: number[] | undefined = metadata.scopes_supported' },
      { code: 2322, text: 'const wrong: string = metadata.resource_documentation' },
    ],
  },
  {
    directory: 'queue', name: '@stacksjs/queue', sdks: [], declaration: 'batch-payload.d.ts',
    runtime: `import { batchMemberPayload, batchTerminalPayload, batchMembershipId } from '@stacksjs/queue/batch-payload.js'
const member = batchMemberPayload({ _batchId: 'untrusted', _batchTerminalHandler: true }, 'batch', 2)
const terminal = batchTerminalPayload(member, 'batch')
if (member._batchId !== 'batch' || member._batchIndex !== 2 || member._batchTerminalHandler !== false || batchMembershipId(member) !== 'batch' || terminal._batchTerminalHandler !== true || batchMembershipId(terminal) !== undefined) throw new Error('Published batch metadata must preserve reserved fields')`,
    prefix: `import { batchMemberPayload, batchTerminalPayload, batchMembershipId } from '@stacksjs/queue/batch-payload.js'
const member = batchMemberPayload(undefined, 'batch', 2)
const terminal = batchTerminalPayload({}, 'batch')
type IsAny<T> = 0 extends (1 & T) ? true : false;`,
    positive: `const id: string = member._batchId;
const index: number = member._batchIndex;
const flag: false = member._batchTerminalHandler;
const terminalId: string = terminal._batchId;
const terminalFlag: true = terminal._batchTerminalHandler;
const membership: string | undefined = batchMembershipId(member);
const extra: unknown = member.applicationPayload;
const safeResult: false = null as unknown as IsAny<typeof member>;
const safeId: false = null as unknown as IsAny<typeof member._batchId>;
const safeIndex: false = null as unknown as IsAny<typeof member._batchIndex>;
const safeTerminal: false = null as unknown as IsAny<typeof terminal._batchTerminalHandler>;`,
    negatives: [
      { code: 2322, text: 'const wrong: number = member._batchId' },
      { code: 2322, text: 'const wrong: string = member._batchIndex' },
      { code: 2322, text: 'const wrong: string = terminal._batchTerminalHandler' },
    ],
  },
  {
    directory: 'types', name: '@stacksjs/types', sdks: ['stripe', 'meilisearch'], declaration: 'payments.d.ts',
    prefix: `import type { CheckoutOptions } from '@stacksjs/types/payments.js'
import type { TableStore } from '@stacksjs/types/tables.js'
type Lines = NonNullable<CheckoutOptions['line_items']>
type Result = NonNullable<TableStore['results']>
declare const result: Result
type IsAny<T> = 0 extends (1 & T) ? true : false;`,
    positive: `const lines: Lines = [{ price: 'price_test', quantity: 2 }];
const time: number = result.processingTimeMs;
const safeLines: false = null as unknown as IsAny<Lines[number]>;
const safeResult: false = null as unknown as IsAny<Result>;`,
    negatives: [
      { code: 2322, text: "const wrong: Lines = [{ price: 'price_test', quantity: 'wrong' }]" },
      { code: 2322, text: 'const wrong: string = result.processingTimeMs' },
    ],
  },
  {
    directory: 'payments', name: '@stacksjs/payments', sdks: ['stripe'], declaration: 'checkout-outcome.d.ts',
    prefix: `import type { CheckoutOutcome } from '@stacksjs/payments/checkout-outcome.js'
declare const outcome: CheckoutOutcome
type IsAny<T> = 0 extends (1 & T) ? true : false;`,
    positive: `const id: string = outcome.session.id;
const status: string = outcome.session.payment_status;
const safe: false = null as unknown as IsAny<CheckoutOutcome['session']>;`,
    negatives: [
      { code: 2322, text: 'const wrong: number = outcome.session.id' },
      { code: 2339, text: 'const phantom = outcome.session.notAStripeSessionMember' },
    ],
  },
  {
    directory: 'orm', name: '@stacksjs/orm', sdks: ['stripe'], declaration: 'traits/billable.d.ts',
    prefix: `import type { BillableMethods } from '@stacksjs/orm/traits/billable'
type Customer = Awaited<ReturnType<BillableMethods['createStripeUser']>>
declare const customer: Customer
type IsAny<T> = 0 extends (1 & T) ? true : false;`,
    positive: `const id: string = customer.id;
const safe: false = null as unknown as IsAny<Customer>;`,
    negatives: [
      { code: 2322, text: 'const wrong: number = customer.id' },
      { code: 2339, text: 'const phantom = customer.notAStripeCustomerMember' },
    ],
  },
  {
    directory: 'orm', name: '@stacksjs/orm', sdks: ['stripe'], declaration: 'index.d.ts',
    additional: ['@stacksjs/validation', '@stacksjs/testing', '@stacksjs/types', '@stacksjs/scheduler'],
    runtime: `import { Schedule as root } from '@stacksjs/scheduler'
import { Schedule as subpath } from '@stacksjs/scheduler/schedule'
if (root !== subpath) throw new Error('Scheduler entrypoints must share their constructor')
if (typeof subpath.prototype.everyMinute !== 'function') throw new Error('Scheduler subpath is not executable')`,
    prefix: `import { defineModel, User } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'
import type { Cdp } from '@stacksjs/testing/browser'
import type { Route, JobOptions, Schedule } from '@stacksjs/types'
const Widget = defineModel({ name: 'SDKWidget', table: 'sdk_widgets', attributes: { title: { type: 'string', validation: { rule: schema.string() } } } })
declare const cdp: Cdp
declare const schedule: Schedule
type IsAny<T> = 0 extends (1 & T) ? true : false;`,
    positive: `const row = await Widget.create({ title: 'SDK' });
const title: string = row.title;
const response = cdp.evaluate<number>('1 + 1');
const numeric: Promise<number> = response;
const routeMethod: Route['method'] = 'GET';
const job: JobOptions = { tries: 3 };
const manyRetries: JobOptions = { tries: 999 };
const timed = schedule.everyMinute();
const safeRow: false = null as unknown as IsAny<typeof row.title>;
const safeResponse: false = null as unknown as IsAny<Awaited<typeof response>>;
const safeSchema: false = null as unknown as IsAny<typeof schema>;
const safeRetryCount: false = null as unknown as IsAny<NonNullable<JobOptions['tries']>>;
const safeSchedule: false = null as unknown as IsAny<typeof timed>;
const userQuery = User.where('id', 1);
const safeUser: false = null as unknown as IsAny<typeof User>;
const safeUserQuery: false = null as unknown as IsAny<typeof userQuery>;`,
    negatives: [
      { code: 2322, text: "const row = await Widget.create({ title: 'SDK' }); const wrong: number = row.title" },
      { code: 2345, text: 'cdp.evaluate<number>(42)' },
      { code: 2322, text: "const method: Route['method'] = 'not-an-http-method'" },
      { code: 2322, text: "const job: JobOptions = { tries: 'many' }" },
      { code: 2322, text: 'const job: JobOptions = { tries: [1, 3] }' },
      { code: 2339, text: 'schedule.everyMinute().notAScheduleMethod()' },
      { code: 2322, text: 'const wrong: boolean = User' },
      { code: 2339, text: 'User.notAModelMethod()' },
    ],
  },
]
const cohortOwners = [...new Map([
  ...fixtures,
  ...fixtures.flatMap(fixture => (fixture.additional ?? []).map(name => ({ directory: name.slice('@stacksjs/'.length), name }))),
  ...['error-handling', 'config', 'router', 'cron', 'cloud', 'validation', 'testing'].map(directory => ({ directory, name: `@stacksjs/${directory}` })),
].map(owner => [owner.directory, owner])).values()]

interface SharedCohort {
  directory: string
  packer: { executable: string, sha256: string, version: string }
  candidates: Candidate[]
  entries: Array<{ name: string, version: string, archive: string, sha256: string }>
}

async function runPool<T, R>(items: readonly T[], concurrency: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index]!, index)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker))
  return results
}

// Pack the workspace cohort once in parallel instead of packing all ~95
// packages sequentially inside every fixture (516+ serial `pantry pack` calls).
let sharedCohort: SharedCohort | undefined

beforeAll(async () => {
  if (process.env.STACKS_TYPE_SDK_ARCHIVES) return
  const packer = Bun.which('pantry')
  if (!packer) throw new Error('The canonical publication packer must be installed through Pantry setup')
  const verProc = Bun.spawn([packer, '--version'], { cwd: checkout, env: publicationEnvironment(), stdout: 'pipe', stderr: 'pipe', timeout: 30_000 })
  const [verCode, verOut, verErr] = await Promise.all([verProc.exited, new Response(verProc.stdout).text(), new Response(verProc.stderr).text()])
  expect(verCode, verOut + verErr).toBe(0)
  const packerInfo = { executable: await realpath(packer), sha256: hash(await readFile(packer)), version: (verOut + verErr).trim() }

  const directory = await mkdtemp(join(tmpdir(), 'stacks-type-sdk-cohort-'))
  const targets = await frameworkBuildTargets(checkout)
  const packedEntries = await runPool(targets, 8, async (ownerDirectory, index) => {
    const owner = JSON.parse(await readFile(join(ownerDirectory, 'package.json'), 'utf8')) as { name: string }
    const candidateArchive = join(directory, `cohort-${index}.tgz`)
    const scratch = await mkdtemp(join(directory, `pack-${index}-`))
    try {
      const child = Bun.spawn([packer, 'pack', ownerDirectory, '--ignore-scripts', '--filename', candidateArchive], {
        cwd: checkout,
        env: { ...publicationEnvironment(), TMPDIR: scratch },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 120_000,
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, stdout + stderr).toBe(0)
    }
    finally {
      await rm(scratch, { recursive: true, force: true })
    }
    const bytes = new Uint8Array(await readFile(candidateArchive))
    const files = await new Bun.Archive(bytes).files()
    const manifestFile = files.get('package/package.json')
    expect(manifestFile).toBeDefined()
    const manifest = await manifestFile!.json()
    expect(manifest.name).toBe(owner.name)
    const { fileHashes, payloadPaths } = await computeFileHashes(files)
    return {
      candidate: { manifest, bytes, files, fileHashes, payloadPaths },
      entry: { name: manifest.name, version: manifest.version, archive: candidateArchive, sha256: hash(bytes) },
    }
  })

  const candidates = packedEntries.map(item => item.candidate)
  for (const candidate of candidates) {
    for (const [name, version] of Object.entries({ ...candidate.manifest.dependencies, ...candidate.manifest.peerDependencies })) {
      if (name.startsWith('@stacksjs/') && version === candidate.manifest.version) {
        expect(candidates.some(provider => provider.manifest.name === name && provider.manifest.version === version),
          `Prepublication provider must supply ${name}@${version}, required by ${candidate.manifest.name}`).toBe(true)
      }
    }
  }
  sharedCohort = { directory, packer: packerInfo, candidates, entries: packedEntries.map(item => item.entry) }
}, 180_000)

afterAll(async () => {
  if (sharedCohort) await rm(sharedCohort.directory, { recursive: true, force: true })
})

// Bound concurrent fixture execution so all 6 fixtures overlap without
// thrashing a 4-vCPU CI runner or exhausting local workstation RAM.
const maxConcurrentFixtures = Math.max(1, Number(process.env.STACKS_TYPE_SDK_CONCURRENCY) || 3)
let activeFixtures = 0
const fixtureQueue: Array<() => void> = []
async function withFixtureSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (activeFixtures >= maxConcurrentFixtures)
    await new Promise<void>(resolve => fixtureQueue.push(resolve))
  activeFixtures++
  try {
    return await fn()
  }
  finally {
    activeFixtures--
    fixtureQueue.shift()?.()
  }
}

// Start the heaviest fixture (`orm/index.d.ts`) first so it overlaps with all
// smaller fixtures instead of sitting at the tail of the suite.
for (const fixture of [...fixtures].reverse()) {
  test.concurrent(`${fixture.name} supplies precise SDK types through ${fixture.declaration}`, async () => await withFixtureSlot(async () => {
    const evidenceBase = process.env.STACKS_TYPE_SDK_EVIDENCE ?? tmpdir()
    await mkdir(evidenceBase, { recursive: true })
    const directory = await mkdtemp(join(evidenceBase, `stacks-type-sdk-${fixture.directory}-`))
    const consumer = join(directory, 'consumer')
    const installCache = join(directory, 'install-cache')
    const source = join(checkout, 'storage/framework/core', fixture.directory)
    const archive = join(directory, 'package.tgz')
    const commands: Array<Record<string, unknown>> = []
    const receipt: Record<string, unknown> = { package: fixture.name, source, directory, installCache, compilerOptions, commands, completed: false }
    let registry: ReturnType<typeof candidateRegistry> | undefined
    const candidates: Candidate[] = []

    async function run(phase: string, args: string[], cwd: string): Promise<{ code: number, output: string }> {
      const child = Bun.spawn(args, { cwd, env: publicationEnvironment(), stdout: 'pipe', stderr: 'pipe', timeout: 120_000 })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      const output = stdout + stderr
      const log = `${commands.length}-${phase}.log`
      await writeFile(join(directory, log), output)
      commands.push({ phase, args, cwd, code, log, diagnostics: [...output.matchAll(/error TS(\d+)/g)].map(match => Number(match[1])) })
      return { code, output }
    }

    try {
      if (process.env.STACKS_TYPE_SDK_ARCHIVES) {
        const version = process.env.STACKS_TYPE_SDK_VERSION
        if (!version) throw new Error('Actual publication archives require STACKS_TYPE_SDK_VERSION')
        for (const owner of cohortOwners) {
          const supplied = resolve(process.env.STACKS_TYPE_SDK_ARCHIVES, `${owner.directory}.tgz`)
          const bytes = new Uint8Array(await readFile(supplied))
          const files = await new Bun.Archive(bytes).files()
          const manifestFile = files.get('package/package.json')
          expect(manifestFile).toBeDefined()
          const manifest = await manifestFile!.json()
          expect(manifest.name).toBe(owner.name)
          expect(manifest.version).toBe(version)
          const { fileHashes, payloadPaths } = await computeFileHashes(files)
          candidates.push({ manifest, bytes, files, fileHashes, payloadPaths })
          if (owner.name === fixture.name) {
            receipt.archiveInput = supplied
            await copyFile(supplied, archive)
          }
        }
      }
      else {
        if (!sharedCohort) throw new Error('Shared prepublication cohort was not initialized')
        receipt.packer = sharedCohort.packer
        const declaration = await readFile(join(source, 'dist', fixture.declaration))
        receipt.declarationSHA256 = hash(declaration)
        candidates.push(...sharedCohort.candidates)
        const fixtureEntry = sharedCohort.entries.find(entry => entry.name === fixture.name)
        if (!fixtureEntry) throw new Error(`Shared cohort is missing ${fixture.name}`)
        await copyFile(fixtureEntry.archive, archive)
        const requests: Array<Record<string, unknown>> = []
        registry = candidateRegistry(candidates, requests)
        receipt.provider = { kind: 'owned-prepublication-candidate-registry', url: registry.url, cohort: sharedCohort.entries, requests, qualification: 'Candidate proof only; actual public publication is not qualified.' }
      }
      receipt.archiveSHA256 = hash(await readFile(archive))
      await mkdir(consumer)
      // Platform declarations are part of the Bun host toolchain. Provider SDKs
      // must come from the library, never from this consumer's dependencies.
      const manifest = { name: 'strict-public-sdk-consumer', private: true, type: 'module', dependencies: { [fixture.name]: `file:${archive}` }, devDependencies: { typescript: '7.0.2', '@types/bun': '1.4.4' } }
      if (fixture.additional) {
        for (const name of fixture.additional) {
          const owner = candidates.find(candidate => candidate.manifest.name === name)
          if (!owner) throw new Error(`The SDK cohort must contain ${name}`)
          Object.assign(manifest.dependencies, { [name]: owner.manifest.version })
        }
      }
      receipt.consumerManifest = manifest
      await writeFile(join(consumer, 'package.json'), JSON.stringify(manifest))
      await writeFile(join(consumer, 'tsconfig.json'), JSON.stringify({ compilerOptions, files: ['control.ts'] }))
      // Both installations share a normal enabled cache owned by this case.
      // Random registry origins must not accumulate copies in the user's cache.
      await writeFile(join(consumer, 'bunfig.toml'), `[install.cache]\ndir = ${JSON.stringify(installCache)}\n`)
      if (registry) await writeFile(join(consumer, '.npmrc'), `registry=${registry.url}\n@stacksjs:registry=${registry.url}\nalways-auth=false\n`)
      const installations: Array<Record<string, unknown>> = []
      receipt.installations = installations
      for (const flags of [[], ['--frozen-lockfile']]) {
        if (flags.length) await rm(join(consumer, 'node_modules'), { recursive: true, force: true })
        const installed = await run(flags.length ? 'frozen-install' : 'install', [process.execPath, '--no-env-file', 'install', ...flags], consumer)
        expect(installed.code, installed.output).toBe(0)
        if ('runtime' in fixture) {
          await writeFile(join(consumer, 'runtime.ts'), fixture.runtime)
          const runtime = await run(flags.length ? 'frozen-runtime' : 'normal-runtime', [process.execPath, '--no-env-file', 'runtime.ts'], consumer)
          expect(runtime.code, runtime.output).toBe(0)
        }
        const lock = hash(await readFile(join(consumer, 'bun.lock')))
        if (flags.length) {
          const previous = receipt.lockSHA256
          if (typeof previous !== 'string') throw new Error('The normal installation must establish a lock hash')
          expect(lock).toBe(previous)
        }
        else receipt.lockSHA256 = lock
        const installedRoot = join(consumer, 'node_modules', fixture.name)
        const installedCandidates: Array<Record<string, unknown>> = []
        const candidateByName = new Map(candidates.map(candidate => [candidate.manifest.name, candidate] as const))
        // Walk `node_modules` ONCE per installation instead of scanning the
        // entire tree once per candidate (~95× redundant full-tree walks).
        const discoveredManifests = new Bun.Glob('node_modules/**/package.json')
        for await (const manifestPath of discoveredManifests.scan({ cwd: consumer, onlyFiles: true, dot: true, followSymlinks: false })) {
          const normalized = manifestPath.replaceAll('\\', '/')
          const marker = normalized.lastIndexOf('node_modules/')
          if (marker < 0) continue
          const packageSegment = normalized.slice(marker + 'node_modules/'.length, -'/package.json'.length)
          const candidate = candidateByName.get(packageSegment)
          if (!candidate) continue
          const identity = JSON.parse(await readFile(join(consumer, manifestPath), 'utf8')) as { name: string, version: string }
          expect(identity.name).toBe(candidate.manifest.name)
          expect(identity.version).toBe(candidate.manifest.version)
          const root = dirname(join(consumer, manifestPath))
          const inventory = await Array.fromAsync(new Bun.Glob('**/*').scan({ cwd: root, onlyFiles: true, dot: true, followSymlinks: false }))
          // Bun adds its own tag and may nest dependency installations. Check
          // those packages separately, without counting them as this payload.
          const payload = inventory.filter(name => candidate.files.has(`package/${name}`) || name !== '.bun-tag' && !name.startsWith('node_modules/'))
          expect(payload.sort()).toEqual(candidate.payloadPaths)
          await Promise.all([...candidate.fileHashes].map(async ([name, expectedHash]) => {
            expect(name.startsWith('package/') && !name.split('/').includes('..')).toBe(true)
            const installed = await readFile(join(root, name.slice('package/'.length)))
            expect(hash(installed), `${candidate.manifest.name}/${name}`).toBe(expectedHash)
          }))
          installedCandidates.push({ name: candidate.manifest.name, version: candidate.manifest.version, root, files: candidate.files.size })
        }
        expect(installedCandidates.some(candidate => candidate.name === fixture.name)).toBe(true)
        installations.push({ phase: flags.length ? 'frozen' : 'normal', lockSHA256: lock, installedCandidates })
        const installedDeclaration = await readFile(join(installedRoot, 'dist', fixture.declaration))
        if (typeof receipt.declarationSHA256 === 'string') expect(hash(installedDeclaration)).toBe(receipt.declarationSHA256)
        else receipt.declarationSHA256 = hash(installedDeclaration)
        const installedManifest = JSON.parse(await readFile(join(installedRoot, 'package.json'), 'utf8'))
        await writeFile(join(directory, 'installed-package.json'), JSON.stringify(installedManifest, null, 2))
        const compiler = JSON.parse(await readFile(join(consumer, 'node_modules/typescript/package.json'), 'utf8'))
        expect(compiler.version).toBe('7.0.2')
        receipt.compiler = { name: compiler.name, version: compiler.version }

        const controls = [{ text: fixture.positive }, ...fixture.negatives]
        await runPool(controls, 4, async (control, index) => {
          const fileName = `control-${index}.ts`
          const configName = `tsconfig-${index}.json`
          await writeFile(join(consumer, fileName), `${fixture.prefix}\n${control.text}\n`)
          await writeFile(join(consumer, configName), JSON.stringify({ compilerOptions, files: [fileName] }))
          const checked = await run(`${flags.length ? 'frozen' : 'normal'}-control-${index}`, [process.execPath, '--no-env-file', join(consumer, 'node_modules/typescript/lib/tsc.js'), '--project', configName], consumer)
          expect(checked.code === 0, checked.output).toBe(index === 0)
          if ('code' in control) {
            expect(checked.output.match(/error TS\d+/g), checked.output).toEqual([`error TS${control.code}`])
            expect(checked.output).toContain(`${fileName}(`)
          }
        })
        for (const sdk of fixture.sdks) {
          expect(typeof installedManifest.dependencies?.[sdk], `${fixture.name}'s public declarations require its own ${sdk} dependency`).toBe('string')
        }
      }
      receipt.completed = true
    }
    finally {
      if (registry) {
        await registry.stop()
        receipt.providerStopped = true
      }
      await writeFile(join(directory, 'receipt.json'), JSON.stringify(receipt, null, 2))
      // Keep archives, locks, controls and logs as evidence; installation is reproducible.
      await rm(join(consumer, 'node_modules'), { recursive: true, force: true })
      await rm(installCache, { recursive: true, force: true })
      if (!process.env.STACKS_TYPE_SDK_EVIDENCE) await rm(directory, { recursive: true, force: true })
    }
  }), 180_000)
}
