import type { BuildOutput } from 'bun'
import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

/**
 * One build, shared by every assertion below.
 *
 * Bundling the router barrel twice in a process that has already registered
 * the stx plugin fails the second build outright ("Unexpected reading file
 * .../bun-plugin-stx/dist/index.js"), which only shows up in a whole-suite run
 * where another file has loaded the plugin first. Memoizing is also simply
 * cheaper: this entrypoint pulls in 445 modules.
 */
let cachedRouterBuild: Promise<BuildOutput> | undefined

function builtWorkspaceEntrypoints(inputs: Iterable<string>): string[] {
  // A dependency under error-handling/node_modules may have its own dist/.
  // Match the workspace package's dist directory, not unrelated descendants.
  return Array.from(inputs).filter(source => /(?:^|\/)(?:storage|error-handling)\/dist\//.test(source))
}

function routerBuild(): Promise<BuildOutput> {
  cachedRouterBuild ??= Bun.build({
    entrypoints: [join(import.meta.dir, 'fixtures/import-router.ts')],
    target: 'bun',
    metafile: true,
    write: false,
  })
  return cachedRouterBuild
}

function runtimeBuild(): Promise<BuildOutput> {
  return Bun.build({
    entrypoints: [join(import.meta.dir, 'fixtures/import-router-runtime.ts')],
    target: 'bun',
    metafile: true,
    write: false,
  })
}

describe('router import graph', () => {
  it('recognizes compiled workspace entrypoints inside nested dependency layouts', () => {
    const forbidden = [
      '../error-handling/dist/handler.js',
      'storage/framework/core/storage/dist/uploaded-file.js',
      'node_modules/@stacksjs/error-handling/dist/http-error.js',
    ]
    expect(builtWorkspaceEntrypoints([
      ...forbidden,
      '../error-handling/node_modules/@stacksjs/stx/dist/index.js',
      '../storage/node_modules/ts-cloud/dist/index.js',
      '../error-handling/src/error-page-renderer.ts',
    ])).toEqual(forbidden)
  })

  it('keeps root-only helpers out of the server runtime entry', async () => {
    const result = await runtimeBuild()

    expect(result.success).toBe(true)
    const inputs = Object.keys(result.metafile?.inputs ?? {})
    expect(inputs.some(source => source.endsWith('/@stacksjs/bun-router/dist/runtime.js'))).toBe(true)
    const runtimeEntries = Object.entries(result.metafile?.inputs ?? {})
      .filter(([source]) => source.endsWith('/router/src/runtime.ts') || source.endsWith('/router/src/stacks-router.ts'))
    const eagerRootImports = runtimeEntries.flatMap(([source, meta]) => meta.imports
      .filter(entry => entry.kind !== 'dynamic-import' && entry.original === '@stacksjs/bun-router')
      .map(() => source))
    expect(eagerRootImports).toEqual([])
    // Walk only statically reachable modules from `router/src/runtime.ts`
    // (ignoring lazy `import()` and `require()` calls) so helper modules like
    // `peer-socket`, `csp`, and `security-headers` cannot quietly re-introduce
    // heavy barrel imports into cold server startup.
    const metafileInputs = result.metafile?.inputs ?? {}
    const runtimeRoot = Object.keys(metafileInputs).find(source => source.endsWith('fixtures/import-router-runtime.ts'))
    expect(runtimeRoot).toBeDefined()
    const staticallyReachable = new Set<string>()
    const queue = [runtimeRoot!]
    while (queue.length > 0) {
      const current = queue.pop()!
      if (staticallyReachable.has(current))
        continue
      staticallyReachable.add(current)
      for (const imp of metafileInputs[current]?.imports ?? []) {
        if (imp.kind !== 'dynamic-import' && imp.kind !== 'require-call' && imp.path in metafileInputs)
          queue.push(imp.path)
      }
    }
    const forbiddenRuntimeEagerImports = [...staticallyReachable]
      .filter(source => source.includes('router/src/') || source.startsWith('src/'))
      .flatMap(source => (metafileInputs[source]?.imports ?? [])
        .filter(entry => entry.kind !== 'dynamic-import' && entry.kind !== 'require-call'
          && (entry.original === '@stacksjs/bun-router'
            || entry.original === '@stacksjs/logging'
            || entry.original === '@stacksjs/config'
            || entry.original?.startsWith('@stacksjs/config/')))
        .map(entry => `${source} -> ${entry.original}`))
    expect(forbiddenRuntimeEagerImports).toEqual([])
    for (const module of [
      'encrypted-session-store.ts',
      // The `Middleware` class is a type here: an application that registers no
      // global middleware should not load it, and `adaptMiddlewareForBunRouter`
      // detects the same objects structurally (stacksjs/stacks#2778).
      'middleware.ts',
      'path-sanitize.ts',
      'session-factory.ts',
      'signed-url.ts',
      'typed-router.ts',
    ]) {
      expect(inputs.some(source => source.endsWith(`/router/src/${module}`))).toBe(false)
    }

    // Optional features must stay out of the runtime entry's static startup graph
    // (lazy-loaded on first use via require/import) so cold HTTP boot stays lean.
    const staticPaths = [...staticallyReachable]
    for (const deferred of [
      '/logging/src/tracing.ts',
      '/pagination/src/index.ts',
      '/path/src/module-resolution.ts',
      '/router/src/cache-control.ts',
      '/router/src/versioning.ts',
      '/router/src/defer.ts',
      '/router/src/response-cookies.ts',
      '/router/src/csp.ts',
      '/router/src/response-hooks.ts',
      '/router/src/request-utils.ts',
      '/router/src/body-parsers.ts',
      '/router/src/route-builtins.ts',
      '/router/src/route-discovery.ts',
      '/router/src/csrf.ts',
      '/router/src/security-headers.ts',
      '/router/src/route-model-binding.ts',
      '/router/src/request-capture.ts',
      '/router/src/domain-constraints.ts',
      '/router/src/action-validation.ts',
      '/router/src/action-runtime.ts',
      '/router/src/middleware-runtime.ts',
      '/database/src/replicas.ts',
    ]) {
      expect(staticPaths.some(source => source.endsWith(deferred))).toBe(false)
    }

    // The router binds route models itself, so it imports the one copy of
    // those helpers rather than keeping a second inline. That stays free only
    // while the module is a leaf: anything it imports loads with every server.
    const routeModelBinding = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('/router/src/route-model-binding.ts'))
    expect(routeModelBinding).toBeDefined()
    expect(routeModelBinding?.[1].imports).toEqual([])

    const routerEntry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('src/stacks-router.ts'))
    const eagerErrorRendererImports = routerEntry?.[1].imports
      .filter(entry => entry.kind !== 'dynamic-import' && entry.path.endsWith('src/error-handler.ts')) ?? []
    const eagerQueryTrackerImports = routerEntry?.[1].imports
      .filter(entry => entry.kind !== 'dynamic-import' && entry.path.endsWith('src/query-tracking.ts')) ?? []
    expect(eagerErrorRendererImports).toEqual([])
    expect(eagerQueryTrackerImports).toHaveLength(1)
  })

  it('keeps optional subsystems out of the success path', async () => {
    const result = await routerBuild()

    expect(result.success).toBe(true)
    const indexEntry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source === 'src/index.ts')
    const indexDatabaseImports = indexEntry?.[1].imports
      .filter(entry => entry.path.includes('database/src/')) ?? []
    expect(indexDatabaseImports).toEqual([])

    const routerEntry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('src/stacks-router.ts'))
    expect(routerEntry).toBeDefined()
    const eagerStorageBarrelImports = routerEntry?.[1].imports
      .filter(entry => entry.path.endsWith('storage/src/index.ts') && entry.kind !== 'dynamic-import') ?? []
    expect(eagerStorageBarrelImports).toEqual([])
    const uploadedFileInputs = Object.keys(result.metafile?.inputs ?? {})
      .filter(source => source.endsWith('storage/src/uploaded-file.ts'))
    expect(uploadedFileInputs).toHaveLength(1)
    const builtDeepEntrypoints = builtWorkspaceEntrypoints(Object.keys(result.metafile?.inputs ?? {}))
    expect(builtDeepEntrypoints).toEqual([])

    const eagerErrorHandlingBarrelImports = Object.entries(result.metafile?.inputs ?? {}).flatMap(([source, meta]) =>
      meta.imports
        .filter(entry => ['src/error-handler.ts', 'src/rate-limit.ts', '../logging/src/index.ts'].includes(source)
          && entry.path.endsWith('error-handling/src/index.ts')
          && entry.kind !== 'dynamic-import')
        .map(entry => `${source} -> ${entry.path}`),
    )
    expect(eagerErrorHandlingBarrelImports).toEqual([])

    const loggingEntry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('logging/src/index.ts'))
    const eagerLoggerDependencies = loggingEntry?.[1].imports
      .filter(entry => entry.kind !== 'dynamic-import'
        && ['@stacksjs/ts-logs', '@stacksjs/error-handling/handler', '@stacksjs/types'].includes(entry.original ?? '')) ?? []
    expect(eagerLoggerDependencies).toEqual([])

    const eagerLoggingImplementationImports = Object.entries(result.metafile?.inputs ?? {}).flatMap(([source, meta]) =>
      meta.imports
        .filter(entry => (source.startsWith('src/') || source.includes('/router/src/'))
          && entry.kind !== 'dynamic-import'
          && /logging\/(?:src|dist)\/index\.(?:ts|js)$/.test(entry.path))
        .map(entry => `${source} -> ${entry.path}`),
    )
    expect(eagerLoggingImplementationImports).toEqual([])
    expect(Object.keys(result.metafile?.inputs ?? {}).some(source => /logging\/(?:src|dist)\/runtime\.(?:ts|js)$/.test(source))).toBe(true)

    const eagerRateLimiterImports = routerEntry?.[1].imports
      .filter(entry => entry.kind !== 'dynamic-import' && entry.path.endsWith('router/src/rate-limit.ts')) ?? []
    expect(eagerRateLimiterImports).toEqual([])

    const eagerCryptoImports = routerEntry?.[1].imports
      .filter(entry => entry.kind !== 'dynamic-import' && entry.original === 'node:crypto') ?? []
    expect(eagerCryptoImports).toEqual([])

    const eagerPathBarrelImports = routerEntry?.[1].imports
      .filter(entry => entry.kind !== 'dynamic-import' && entry.original === '@stacksjs/path') ?? []
    expect(eagerPathBarrelImports).toEqual([])
    const projectPathImports = routerEntry?.[1].imports
      .filter(entry => entry.kind !== 'dynamic-import' && entry.original === '@stacksjs/path/project') ?? []
    expect(projectPathImports).toHaveLength(1)

    const rateLimitEntry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('router/src/rate-limit.ts'))
    const eagerActionLimiterDependencies = rateLimitEntry?.[1].imports
      .filter(entry => entry.kind !== 'dynamic-import'
        && (entry.path.includes('ts-rate-limiter') || entry.path.endsWith('error-handling/src/http-error.ts'))) ?? []
    expect(eagerActionLimiterDependencies).toEqual([])

    const middlewareRuntimeEntry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('router/src/middleware-runtime.ts'))
    const classOnlyHttpErrorImports = [
      ...(routerEntry?.[1].imports ?? []),
      ...(middlewareRuntimeEntry?.[1].imports ?? []),
      ...(rateLimitEntry?.[1].imports ?? []),
    ].filter(entry => entry.original?.startsWith('@stacksjs/error-handling/http'))
    expect(classOnlyHttpErrorImports.length).toBeGreaterThan(0)
    expect(classOnlyHttpErrorImports.every(entry =>
      entry.kind === 'dynamic-import'
      && entry.original === '@stacksjs/error-handling/http-error',
    )).toBe(true)

    // The request validator is imported on demand. The custom-message helper
    // is required on demand for a message object and resolves the upstream
    // provider only when a failure needs its rule name. Neither eagerly loads
    // the validation package's graph on the success path.
    const actionValidationEntry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('router/src/action-validation.ts'))
    const requestValidationImports = [
      ...(routerEntry?.[1].imports ?? []),
      ...(actionValidationEntry?.[1].imports ?? []),
    ].filter(entry => entry.original?.startsWith('@stacksjs/validation'))
    expect(requestValidationImports.map(entry => `${entry.kind}:${entry.original}`).sort()).toEqual([
      'dynamic-import:@stacksjs/validation/request-validator',
      'require-call:@stacksjs/validation/conditional',
      'require-call:@stacksjs/validation/messages',
    ])
    const validationMessagesEntry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('validation/src/messages.ts'))
    expect(validationMessagesEntry).toBeDefined()
    expect(validationMessagesEntry?.[1].imports.map(entry => `${entry.kind}:${entry.original}`)).toEqual([
      'require-call:@stacksjs/ts-validation',
    ])
  })

  /**
   * The barrel re-exports the signed-URL helpers, so a static `node:crypto`
   * import anywhere under `src/` initialises the optional native subsystem for
   * every application that imports the router - including the great majority
   * that never verify a signed URL. Asserting over the whole source tree rather
   * than one file is the point: this was reintroduced once already by a helper
   * added beside `stacks-router.ts` (stacksjs/stacks#2450).
   */
  it('keeps native crypto out of every router source file', async () => {
    const result = await routerBuild()

    expect(result.success).toBe(true)
    const eagerCryptoImporters = Object.entries(result.metafile?.inputs ?? {})
      .filter(([source]) => source.startsWith('src/') || source.includes('router/src/'))
      .filter(([, meta]) => meta.imports.some(entry =>
        entry.kind !== 'dynamic-import'
        && (entry.original === 'node:crypto' || entry.original === 'crypto'),
      ))
      .map(([source]) => source)

    expect(eagerCryptoImporters).toEqual([])
  })

  it('defers session encryption until an encrypted store is used', async () => {
    const result = await Bun.build({
      entrypoints: [join(import.meta.dir, '../src/encrypted-session-store.ts')],
      target: 'bun',
      metafile: true,
      write: false,
    })

    expect(result.success).toBe(true)
    const entry = Object.entries(result.metafile?.inputs ?? {})
      .find(([source]) => source.endsWith('/encrypted-session-store.ts'))
    const eagerEncryptionDependencies = entry?.[1].imports
      .filter(dependency => dependency.kind !== 'dynamic-import'
        && dependency.original === '@stacksjs/security') ?? []
    expect(eagerEncryptionDependencies).toEqual([])
  })
})
