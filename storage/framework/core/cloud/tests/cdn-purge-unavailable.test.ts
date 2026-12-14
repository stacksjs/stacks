/**
 * A CDN the config describes and this process cannot purge says why.
 *
 * MapsHQ is fronted by Cloudflare (`compute.proxy.cdn`, a Cloudflare DNS
 * zone), and its `release:activated` listener purges the previous release's
 * cache tag from the running app. `buddy deploy` keeps CLOUDFLARE_API_TOKEN
 * off the server, so both Cloudflare paths resolved to nothing and the purge
 * reported "No CDN is configured" about an app whose every response carries
 * `cf-ray`. These use ts-cloud's real plan resolution on that config's shape.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import * as tsCloud from '@stacksjs/ts-cloud'
import { cdnPurgerFromConfig, purgeCdn, useCdnPurger } from '../src/cdn-purge'

afterEach(() => useCdnPurger(null))

const NO_CDN = 'No CDN is configured'

/** config/cloud.ts as MapsHQ writes it, cut to what the purge reads. */
function frontedByCloudflare() {
  return {
    infrastructure: {
      compute: {
        proxy: {
          cdn: { provider: 'cloudflare', secret: 'origin-secret', cloudflare: { skipOriginProbe: true } },
        },
      },
      dns: {
        provider: 'cloudflare',
        domain: 'mapshq.test',
        registrar: { provider: 'porkbun' },
        zone: { ssl: 'strict' },
      },
    },
    sites: {
      api: { domain: 'api.mapshq.test' },
      main: { domain: 'mapshq.test' },
    },
  }
}

describe('cdnPurgerFromConfig', () => {
  test('a Cloudflare-fronted app with no token in this process gets the reason, not "no CDN"', () => {
    const { purger, reason } = cdnPurgerFromConfig(frontedByCloudflare(), {}, tsCloud as any)

    expect(purger).toBeNull()
    expect(reason).not.toBeNull()
    expect(reason).not.toContain(NO_CDN)
    expect(reason).toContain('infrastructure.compute.proxy.cdn')
    expect(reason).toContain('CLOUDFLARE_API_TOKEN')
    expect(reason).toContain('deployOnlyEnv.keep')
  })

  test('the same app with a token purges the zone through Cloudflare', () => {
    const { purger, reason } = cdnPurgerFromConfig(frontedByCloudflare(), { CLOUDFLARE_API_TOKEN: 'token' }, tsCloud as any)

    expect(reason).toBeNull()
    expect(purger?.name).toBe('cloudflare')
  })

  test('a Cloudflare DNS zone without the proxy CDN gives the DNS reason', () => {
    const config = frontedByCloudflare()
    delete (config.infrastructure.compute.proxy as { cdn?: unknown }).cdn
    const { purger, reason } = cdnPurgerFromConfig(config, {}, tsCloud as any)

    expect(purger).toBeNull()
    expect(reason).toContain('infrastructure.dns')
    expect(reason).toContain('CLOUDFLARE_API_TOKEN')
  })

  test('an app with no CDN at all has no reason to give', () => {
    expect(cdnPurgerFromConfig({ infrastructure: {} }, {}, tsCloud as any)).toEqual({ purger: null, reason: null })
    expect(cdnPurgerFromConfig(undefined, {}, tsCloud as any)).toEqual({ purger: null, reason: null })
  })

  test('CloudFront from the environment still wins over a Cloudflare config it cannot use', () => {
    const { purger, reason } = cdnPurgerFromConfig(frontedByCloudflare(), { CLOUDFRONT_DISTRIBUTION_ID: 'E123' }, { ...tsCloud, CloudFrontClient: class { async send() { return {} } } } as any)

    expect(reason).toBeNull()
    expect(purger?.name).toBe('cloudfront')
  })
})

describe('purgeCdn', () => {
  test('reports why the configured CDN cannot be purged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cdn-purge-unavailable-'))
    const cwd = process.cwd()
    const token = process.env.CLOUDFLARE_API_TOKEN
    const distribution = process.env.CLOUDFRONT_DISTRIBUTION_ID
    delete process.env.CLOUDFLARE_API_TOKEN
    delete process.env.CLOUDFRONT_DISTRIBUTION_ID
    try {
      mkdirSync(join(root, 'config'))
      writeFileSync(join(root, 'config', 'cloud.ts'), `export const tsCloud = ${JSON.stringify(frontedByCloudflare())}\n`)
      // The project root is the working directory when no `storage` tree
      // encloses it, as in a temporary directory.
      process.chdir(root)
      useCdnPurger(null)

      const result = await purgeCdn({ tags: ['release-2026-11-18.0'] })

      expect(result.provider).toBe('none')
      expect(result.ok).toBe(false)
      expect(result.results[0]?.error).not.toContain(NO_CDN)
      expect(result.results[0]?.error).toContain('CLOUDFLARE_API_TOKEN')
    }
    finally {
      process.chdir(cwd)
      if (token !== undefined)
        process.env.CLOUDFLARE_API_TOKEN = token
      if (distribution !== undefined)
        process.env.CLOUDFRONT_DISTRIBUTION_ID = distribution
      rmSync(root, { recursive: true, force: true })
    }
  })
})
