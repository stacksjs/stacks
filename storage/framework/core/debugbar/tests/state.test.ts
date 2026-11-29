import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { transports } from '@stacksjs/logging'
import { collectorsInstalled } from '../src/collectors'
import { handleDebugbarRequest } from '../src/endpoints'
import { installApiDebugbar } from '../src/middleware'
import { bootDebugbar, debugbarEnabled, debugbarRuntime } from '../src/runtime'
import { isDebugbarEnabled, isExcludedPath, isProductionEnvironment, resolveDebugbarConfig } from '../src/state'
import { createViewsDebugbar } from '../src/views'
import { LOCAL, PRODUCTION, teardown, temporaryDirectory } from './helpers'

afterEach(teardown)

describe('whether the debugbar is enabled', () => {
  it('is on by default in local and development', () => {
    expect(isDebugbarEnabled(undefined, { env: { APP_ENV: 'local' } })).toBe(true)
    expect(isDebugbarEnabled({}, { env: { APP_ENV: 'development' } })).toBe(true)
    expect(isDebugbarEnabled({}, { env: {}, appEnv: 'local' })).toBe(true)
  })

  it('is off by default anywhere else', () => {
    expect(isDebugbarEnabled({}, { env: { APP_ENV: 'staging' } })).toBe(false)
    expect(isDebugbarEnabled({}, { env: { APP_ENV: 'testing' } })).toBe(false)
    expect(isDebugbarEnabled({}, { env: {} })).toBe(false)
  })

  it('is off when APP_DEBUG is false', () => {
    for (const value of ['false', '0', 'off', 'FALSE'])
      expect(isDebugbarEnabled({}, { env: { APP_ENV: 'local', APP_DEBUG: value } })).toBe(false)
    expect(isDebugbarEnabled({}, { env: { APP_ENV: 'local', APP_DEBUG: 'true' } })).toBe(true)
  })

  it('follows an explicit setting outside production', () => {
    expect(isDebugbarEnabled({ enabled: false }, { env: { APP_ENV: 'local' } })).toBe(false)
    expect(isDebugbarEnabled({ enabled: true }, { env: { APP_ENV: 'staging' } })).toBe(true)
    expect(isDebugbarEnabled({ enabled: true }, { env: { APP_ENV: 'local', APP_DEBUG: 'false' } })).toBe(true)
  })
})

describe('production', () => {
  it('is recognised from APP_ENV, from config, and from NODE_ENV when APP_ENV is silent', () => {
    expect(isProductionEnvironment({ env: { APP_ENV: 'production' } })).toBe(true)
    expect(isProductionEnvironment({ env: { APP_ENV: 'Production ' } })).toBe(true)
    expect(isProductionEnvironment({ env: { APP_ENV: 'prod' } })).toBe(true)
    expect(isProductionEnvironment({ env: {}, appEnv: 'production' })).toBe(true)
    expect(isProductionEnvironment({ env: { NODE_ENV: 'production' } })).toBe(true)
    expect(isProductionEnvironment({ env: { APP_ENV: 'local', NODE_ENV: 'production' } })).toBe(false)
    expect(isProductionEnvironment({ env: { APP_ENV: 'local' } })).toBe(false)
  })

  it('wins a disagreement between the environment and the config', () => {
    expect(isProductionEnvironment({ env: { APP_ENV: 'local' }, appEnv: 'production' })).toBe(true)
    expect(isDebugbarEnabled({ enabled: true }, { env: { APP_ENV: 'local' }, appEnv: 'production' })).toBe(false)
  })

  it('cannot be enabled by any configuration', () => {
    const everything = { enabled: true, allowRemote: true, signInAs: { enabled: true } }
    expect(isDebugbarEnabled(everything, PRODUCTION)).toBe(false)
    expect(isDebugbarEnabled(everything, { env: { APP_ENV: 'production', APP_DEBUG: 'true' } })).toBe(false)
    expect(debugbarEnabled({ ...PRODUCTION, config: everything })).toBe(false)
  })

  it('boots nothing: no runtime, no hooks, no storage, no middleware, no endpoints', async () => {
    const directory = `${temporaryDirectory()}/records`
    const config = { enabled: true, allowRemote: true, storage: { path: directory }, signInAs: { enabled: true } }
    const logTransports = transports().length

    expect(bootDebugbar('api', { ...PRODUCTION, config })).toBeUndefined()
    expect(bootDebugbar('views', { ...PRODUCTION, config })).toBeUndefined()
    expect(createViewsDebugbar({ ...PRODUCTION, config })).toBeUndefined()

    const registered: unknown[] = []
    expect(installApiDebugbar({ use: (handler: unknown) => registered.push(handler) }, { ...PRODUCTION, config })).toBe(false)
    expect(registered).toHaveLength(0)

    expect(debugbarRuntime()).toBeUndefined()
    expect(collectorsInstalled()).toBe(false)
    expect(transports().length).toBe(logTransports)
    expect(existsSync(directory)).toBe(false)

    // With no runtime every path, sign-in included, is an ordinary 404.
    for (const [method, path] of [['GET', 'requests'], ['GET', 'assets/debugbar.js'], ['GET', 'users'], ['POST', 'sign-in-as'], ['POST', 'sign-out']] as const) {
      const response = await handleDebugbarRequest(new Request(`http://localhost/__debugbar/${path}`, { method }), debugbarRuntime(), { peer: '127.0.0.1' })
      expect(response.status).toBe(404)
      expect(response.headers.get('set-cookie')).toBeNull()
    }
  })

  it('boots the same configuration in a local environment', () => {
    const directory = temporaryDirectory()
    const runtime = bootDebugbar('api', { ...LOCAL, config: { storage: { path: directory } } })
    expect(runtime).toBeDefined()
    expect(collectorsInstalled()).toBe(true)
    expect(existsSync(`${directory}/.gitignore`)).toBe(true)
  })
})

describe('settings', () => {
  it('fills in defaults and keeps bounds sane', () => {
    const resolved = resolveDebugbarConfig({ queries: { nPlusOneThreshold: 0, maxQueries: -1 }, storage: { maxRequests: 0 } }, '/tmp/x')
    expect(resolved.storage).toEqual({ path: '/tmp/x', maxRequests: 200 })
    expect(resolved.queries).toEqual({ slowThresholdMs: 100, nPlusOneThreshold: 5, backtrace: true, maxQueries: 500 })
    expect(resolveDebugbarConfig({ queries: { nPlusOneThreshold: 1 } }, '/tmp/x').queries.nPlusOneThreshold).toBe(2)
  })

  it('never collects its own endpoints, assets or dev-server internals', () => {
    for (const path of ['/__debugbar/requests', '/_stx/runtime.js', '/__hmr', '/favicon.ico', '/assets/app.css', '/logo.svg'])
      expect(isExcludedPath(path, [])).toBe(true)
    for (const path of ['/', '/cars', '/api/cars/1', '/reports.json'])
      expect(isExcludedPath(path, [])).toBe(false)
  })

  it('honours configured exclusions, exact and by prefix', () => {
    expect(isExcludedPath('/health', ['/health'])).toBe(true)
    expect(isExcludedPath('/health/deep', ['/health'])).toBe(false)
    expect(isExcludedPath('/api/dashboard/stats', ['/api/dashboard/*'])).toBe(true)
  })
})
