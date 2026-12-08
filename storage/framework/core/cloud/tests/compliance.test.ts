/**
 * What a compliance profile changes in the AWS stack a deploy builds
 * (stacksjs/stacks#3623): under `hipaa` a Postgres or MySQL database runs
 * Multi-AZ unless its entry says otherwise. ts-cloud builds the stack and
 * knows nothing of the profile, so every place Stacks hands it the config
 * has to pass the config through `withComplianceDefaults()`.
 */
import type { CloudConfig } from '@stacksjs/ts-cloud'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { InfrastructureGenerator } from '@stacksjs/ts-cloud'
import { withComplianceDefaults } from '../src/compliance'

const app = (databases: Record<string, unknown>, environmentDatabases?: Record<string, unknown>): CloudConfig => ({
  project: { name: 'My App', slug: 'my-app', region: 'us-east-1' },
  mode: 'serverless',
  environments: {
    production: { type: 'production', ...(environmentDatabases ? { infrastructure: { databases: environmentDatabases } } : {}) },
    staging: { type: 'staging' },
  },
  infrastructure: { containers: { api: { port: 3000 } }, databases },
}) as CloudConfig

function frozen<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) frozen(child)
    Object.freeze(value)
  }
  return value
}

describe('withComplianceDefaults', () => {
  test('hipaa runs every Postgres and MySQL database Multi-AZ that does not say otherwise', () => {
    const config = frozen(app({
      main: { engine: 'postgres' },
      reports: { engine: 'mysql' },
      archive: { engine: 'postgres', multiAZ: false },
      sessions: { engine: 'dynamodb' },
    }))
    const databases = withComplianceDefaults(config, 'hipaa').infrastructure!.databases!

    expect(databases.main).toEqual({ engine: 'postgres', multiAZ: true })
    expect(databases.reports).toEqual({ engine: 'mysql', multiAZ: true })
    // The app's own answer wins, as with every profile default.
    expect(databases.archive).toEqual({ engine: 'postgres', multiAZ: false })
    // DynamoDB has no instances to put in two zones.
    expect(databases.sessions).toEqual({ engine: 'dynamodb' })
  })

  test('a database an environment declares is covered too', () => {
    const config = frozen(app({ main: { engine: 'postgres' } }, { main: { engine: 'postgres', instanceClass: 'db.t3.large' } }))
    const result = withComplianceDefaults(config, 'hipaa')
    expect(result.environments.production.infrastructure?.databases?.main).toEqual({ engine: 'postgres', instanceClass: 'db.t3.large', multiAZ: true })
    expect(result.environments.staging).toBe(config.environments.staging)
  })

  test('soc2, no profile, or nothing to change returns the config itself', () => {
    const config = frozen(app({ main: { engine: 'postgres' } }))
    expect(withComplianceDefaults(config, 'soc2')).toBe(config)
    expect(withComplianceDefaults(config, false)).toBe(config)

    const settled = frozen(app({ main: { engine: 'postgres', multiAZ: false }, sessions: { engine: 'dynamodb' } }))
    expect(withComplianceDefaults(settled, 'hipaa')).toBe(settled)
  })

  test('the stack ts-cloud builds from it has a Multi-AZ instance', () => {
    const multiAzOf = (config: CloudConfig): unknown => {
      const template = JSON.parse(new InfrastructureGenerator({ config, environment: 'production' }).generate().toJSON())
      const instances = Object.values(template.Resources).filter((resource: any) => resource.Type === 'AWS::RDS::DBInstance') as any[]
      expect(instances).toHaveLength(1)
      return instances[0].Properties.MultiAZ
    }
    expect(multiAzOf(withComplianceDefaults(app({ main: { engine: 'postgres' } }), 'hipaa'))).toBe(true)
    expect(multiAzOf(withComplianceDefaults(app({ main: { engine: 'postgres' } }), false))).toBe(false)
  })
})

describe('every place Stacks builds a stack applies the profile', () => {
  test('each file that constructs an InfrastructureGenerator passes its config through withComplianceDefaults', () => {
    const root = resolve(import.meta.dir, '../../../../..')
    const grep = Bun.spawnSync({ cmd: ['git', 'grep', '-l', 'new InfrastructureGenerator(', '--', '*.ts'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    expect(grep.exitCode, grep.stderr.toString()).toBe(0)

    const sites = grep.stdout.toString().trim().split('\n').filter(file => !/(^|\/)(tests?|dist)\//.test(file) && !file.endsWith('.test.ts'))
    // The deploy action, `buddy cloud --diff`, the Cloud class, and the older
    // deploy entry points. Fewer means the search no longer finds them.
    expect(sites.length).toBeGreaterThanOrEqual(6)

    for (const file of sites) {
      const source = readFileSync(resolve(root, file), 'utf8')
      const constructed = source.match(/new InfrastructureGenerator\(/g)?.length ?? 0
      const applied = source.match(/new InfrastructureGenerator\(\{\s*config: withComplianceDefaults\(/g)?.length ?? 0
      expect([file, applied]).toEqual([file, constructed])
    }
  })
})
