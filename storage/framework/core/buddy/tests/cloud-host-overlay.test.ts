import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyPrivateCloudOverlay,
  privateCloudOverlayFiles,
  resolvePrivateCloudOverlay,
} from '../src/cloud-host-overlay'

let root: string

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cloud-overlay-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function write(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
}

describe('private cloud host overlay (#3083)', () => {
  it('returns null overlay with no warnings on an empty machine', () => {
    const resolved = resolvePrivateCloudOverlay({ env: {}, cwd: root, home: root })
    expect(resolved.overlay).toBeNull()
    expect(resolved.sources).toEqual([])
    expect(resolved.warnings).toEqual([])
  })

  it('reads private files and STACKS_CLOUD_HOST_OVERLAY in precedence order and merges box-specific details', () => {
    const privateDir = join(root, 'private')
    const homeDir = join(root, 'home')
    const appDir = join(root, 'app')

    write(join(appDir, 'storage/cloud/host-overlay.json'), JSON.stringify({
      infrastructure: {
        compute: {
          firewall: { enabled: true, allowedPorts: [25, 465] },
          monitoring: { filesystems: [{ path: '/var/lib/mail-storage', requiredMount: true }] },
        },
      },
    }))

    write(join(homeDir, '.config/stacks/host-overlay.json'), JSON.stringify({
      infrastructure: {
        compute: {
          firewall: { allowedPorts: [587, 993] },
          deploymentStorage: {
            locks: ['/run/lock/mail-host-maintenance.lock'],
            dependentUnits: ['mail-host-maintenance.service'],
          },
        },
      },
    }))

    write(join(privateDir, 'host-overlay.json'), JSON.stringify({
      infrastructure: {
        compute: {
          managedServices: {
            vitess: {
              mode: 'cluster',
              cell: 'zone1',
              keyspaces: [{ name: 'tenant_a', sharded: false }],
              vtgatePort: 15306,
              username: 'tenant_a',
              password: { env: 'TENANT_A_DB_PASSWORD' },
              bindAddress: '127.0.0.1',
            },
          },
          persistentStorage: {
            volume: 'deployments',
            migrateExisting: true,
            locks: ['/run/lock/mail-host-maintenance.lock'],
            deploymentLocks: ['/var/www/tenant-a/.ts-cloud/deploy.lock'],
            paths: [{ path: '/var/www/tenant-a/blobs', units: ['tenant-a.service'] }],
          },
        },
      },
    }))

    const files = privateCloudOverlayFiles({ env: { STACKS_PRIVATE_DIR: privateDir }, cwd: appDir, home: homeDir })
    expect(files).toEqual([
      join(privateDir, 'host-overlay.json'),
      join(homeDir, '.config/stacks/host-overlay.json'),
      join(appDir, 'storage/cloud/host-overlay.json'),
    ])

    const resolved = resolvePrivateCloudOverlay({
      env: {
        STACKS_PRIVATE_DIR: privateDir,
        TENANT_A_DB_PASSWORD: 'resolved-secret-value',
        STACKS_CLOUD_HOST_OVERLAY: JSON.stringify({
          cloud: { attachTo: 'shared-box' },
          infrastructure: {
            compute: {
              firewall: { allowedPorts: [8008, 8443] },
            },
          },
        }),
      },
      cwd: appDir,
      home: homeDir,
    })

    expect(resolved.warnings).toEqual([])
    expect(resolved.sources).toHaveLength(4)

    const base = {
      project: { name: 'app', slug: 'app' },
      cloud: { provider: 'hetzner' },
      infrastructure: {
        compute: {
          firewall: { enabled: true, allowedPorts: [22, 80, 443] },
          monitoring: { enabled: true, filesystems: ['/'] },
        },
      },
    }

    const merged = applyPrivateCloudOverlay(base, resolved.overlay) as any
    expect(merged.cloud.attachTo).toBe('shared-box')
    expect(merged.infrastructure.compute.firewall.allowedPorts).toEqual([22, 25, 80, 443, 465, 587, 993, 8008, 8443])
    expect(merged.infrastructure.compute.managedServices.vitess.password).toBe('resolved-secret-value')
    expect(merged.infrastructure.compute.managedServices.vitess.keyspaces).toEqual([{ name: 'tenant_a', sharded: false }])
    expect(merged.infrastructure.compute.persistentStorage.paths).toEqual([{ path: '/var/www/tenant-a/blobs', units: ['tenant-a.service'] }])
    expect(merged.infrastructure.compute.deploymentStorage.dependentUnits).toEqual(['mail-host-maintenance.service'])
    expect(merged.infrastructure.compute.monitoring.filesystems).toEqual(['/', { path: '/var/lib/mail-storage', requiredMount: true }])

    // Does not mutate the original config object.
    expect(base.infrastructure.compute.firewall.allowedPorts).toEqual([22, 80, 443])
  })

  it('warns on malformed overlay files or env JSON without crashing, and drops prototype pollution keys', () => {
    write(join(root, 'storage/cloud/host-overlay.json'), '{ broken json')
    const resolved = resolvePrivateCloudOverlay({
      env: {
        STACKS_CLOUD_HOST_OVERLAY: '{"__proto__":{"polluted":true},"infrastructure":{"compute":{"firewall":{"allowedPorts":[25,-1,99999]}}}}',
      },
      cwd: root,
      home: root,
    })
    expect(resolved.warnings.length).toBe(1)
    const merged = applyPrivateCloudOverlay({ infrastructure: { compute: {} } }, resolved.overlay) as any
    expect(({} as any).polluted).toBeUndefined()
    expect(merged.infrastructure.compute.firewall.allowedPorts).toEqual([25])
  })
})
