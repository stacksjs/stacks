import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listPublishableConfigs, publishConfigFiles } from '../src/commands/config-cli'
import { appIdentity, templatePlaceholders } from '../src/scaffold-app'

const APP_CONFIG = join(import.meta.dir, '../../../defaults/scaffold/config')
const CREATE_COMMAND = join(import.meta.dir, '../src/commands/create.ts')

const templates = existsSync(APP_CONFIG)
  ? readdirSync(APP_CONFIG).filter(file => file.endsWith('.ts'))
  : []

describe('the generated app config template', () => {
  test('contains every config file a generated app must not inherit', () => {
    // `buddy-bot.ts` joined the list in stacksjs/stacks#2574: buddy-bot needs
    // `repository.owner`/`name`, and the framework's copy names stacksjs/stacks,
    // so an app without a template here inherits a bot aimed at this repository.
    // app/blog/code-style/docs/library/mobile joined when the scaffold stopped
    // shipping stacksjs.com: each named the site (its description and redirect
    // domain, "The Stacks Blog", stacksjs.com/docs, the @stacksjs npm scope,
    // com.stacksjs.app) or counted its pages (stx lint baselines).
    // `server.ts` joined when stacksjs.com turned on a render cache shared
    // between visitors (`cache.renderVary: 'url'`). That is a claim about this
    // site's pages, every one the same for everybody, and a new app has made
    // no such claim about pages it has not written yet.
    expect(templates.sort()).toEqual(['analytics.ts', 'app.ts', 'blog.ts', 'buddy-bot.ts', 'changelog.ts', 'cloud.ts', 'code-style.ts', 'dns.ts', 'docs.ts', 'email.ts', 'library.ts', 'mobile.ts', 'phone.ts', 'server.ts', 'sites.ts', 'socials.ts', 'team.ts'])
  })

  test('does not hand a new app the site\'s shared render cache', () => {
    const source = readFileSync(join(APP_CONFIG, 'server.ts'), 'utf8')
    expect(source).not.toContain('renderVary')
    expect(source).not.toMatch(/^\s*cache:/m)
    expect(source).toContain('satisfies ServerConfig')
  })

  test('contains no Stacks production ownership', () => {
    const forbidden = [
      "attachTo: 'stacks'",
      'Z01455702Q7952O6RCY37',
      'stacks-production-app',
      "domain: 'stacksjs.com'",
      'chris@stacksjs.com',
      // The framework repository, which buddy-bot would otherwise open pull
      // requests against from the app's own CI.
      "owner: 'stacksjs'",
      "name: 'stacks'",
      // stacksjs.com's identity, which app, blog, docs, library and mobile
      // used to carry.
      "redirectUrls: ['stacksjs.com']",
      'https://stacksjs.com/docs',
      "url: 'https://stacksjs.com'",
      'The Stacks Blog',
      'Stacks Documentation',
      "owner: '@stacksjs'",
      'Chris Breuer',
      'Forward to Chris',
      'home-lang',
      'https://github.com/stacksjs/stacks',
      'stacks.localhost',
      'com.stacksjs.app',
    ]

    const offenders: string[] = []
    for (const file of templates) {
      const source = readFileSync(join(APP_CONFIG, file), 'utf8')
      for (const value of forbidden) {
        if (source.includes(value))
          offenders.push(`${file}: ${value}`)
      }
    }

    expect(offenders).toEqual([])
  })

  test('keeps external infrastructure opt-in', () => {
    const analytics = readFileSync(join(APP_CONFIG, 'analytics.ts'), 'utf8')
    const cloud = readFileSync(join(APP_CONFIG, 'cloud.ts'), 'utf8')
    const dns = readFileSync(join(APP_CONFIG, 'dns.ts'), 'utf8')
    const email = readFileSync(join(APP_CONFIG, 'email.ts'), 'utf8')
    const team = readFileSync(join(APP_CONFIG, 'team.ts'), 'utf8')

    expect(analytics).toContain("driver: 'analyticshq'")
    // From the environment, so a deploy sets the id without a code change, and
    // empty when it is unset: an empty site id emits no tracking tags.
    expect(analytics).toContain("siteId: env.ANALYTICSHQ_SITE_ID || ''")
    expect(analytics).not.toMatch(/siteId: '[^']+'/)
    expect(cloud).toContain('APP_DOMAIN = env.APP_DOMAIN || undefined')
    expect(cloud).not.toContain('hostedZoneId')
    expect(dns).toContain('a: []')
    // Mail-server reconciliation, specifically. This used to be enforced as a
    // repository-wide ban on the substring `enabled: true`, which is not what
    // it means - the first template to legitimately enable something of its own
    // tripped it (stacksjs/stacks#2574).
    expect(email).toContain('enabled: false')
    expect(email).not.toContain('enabled: true')
    expect(email).toContain('mailboxes: []')
    expect(team).toContain('members: {}')
  })
})

describe('the analytics site id comes from the environment', () => {
  const repo = join(import.meta.dir, '../../../../..')

  test('the key is declared, with an empty default', () => {
    const env = readFileSync(join(repo, 'config/env.ts'), 'utf8')

    expect(/ANALYTICSHQ_SITE_ID: \{\s+validation: schema\.string\(\),\s+default: '',/.test(env)).toBe(true)
  })

  test('the example lists it unset', () => {
    const example = readFileSync(join(repo, '.env.example'), 'utf8')

    expect(example.split('\n')).toContain('ANALYTICSHQ_SITE_ID=')
  })
})

describe('buddy new installs the app config template', () => {
  const source = readFileSync(CREATE_COMMAND, 'utf8')

  test('renders project identity tokens', () => {
    expect(source).toContain('applyAppConfigTemplate(path)')
    expect(source).toContain('renderTemplate(template, identity)')
  })

  test('every placeholder a template uses is one the scaffold renders', () => {
    // A misspelt token is not an error anywhere: it ships verbatim, and the
    // app's config says `__APP_NMAE__` until someone reads it.
    const known = Object.keys(templatePlaceholders(appIdentity('/tmp/my-app')))
    const unknown = templates.flatMap(file =>
      [...readFileSync(join(APP_CONFIG, file), 'utf8').matchAll(/__[A-Z_]+__/g)]
        .map(match => match[0])
        .filter(token => !known.includes(token))
        .map(token => `${file}: ${token}`))

    expect(unknown).toEqual([])
  })

  test('runs before the framework tree is removed', () => {
    expect(source.indexOf('applyAppConfigTemplate(path)'))
      .toBeLessThan(source.indexOf('await unvendorCore(path, options'))
  })
})

describe('buddy config:publish', () => {
  test('lists publishable configs, renders app placeholders on publish, and respects existing files unless --force', () => {
    const root = mkdtempSync(join(tmpdir(), 'acme-store-'))
    const templatesDir = join(root, 'node_modules/@stacksjs/defaults/project/config')
    try {
      mkdirSync(templatesDir, { recursive: true })
      writeFileSync(join(root, 'node_modules/@stacksjs/defaults/package.json'), '{"name":"@stacksjs/defaults"}\n')
      writeFileSync(join(templatesDir, 'team.ts'), "export default { name: '__APP_NAME__', members: {} }\n")
      writeFileSync(join(templatesDir, 'maps.ts'), "export default { driver: 'nominatim' }\n")
      mkdirSync(join(root, 'config'), { recursive: true })
      writeFileSync(join(root, 'config/maps.ts'), "export default { driver: 'mapshq' }\n")

      expect(listPublishableConfigs(root)).toEqual([
        { name: 'maps', file: 'config/maps.ts', published: true },
        { name: 'team', file: 'config/team.ts', published: false },
      ])

      // Dry run writes nothing
      const dry = publishConfigFiles(root, { names: ['team', 'maps', 'nope'], dryRun: true })
      expect(dry).toEqual({ published: ['config/team.ts'], skipped: ['config/maps.ts'], unknown: ['nope'], dryRun: true })
      expect(existsSync(join(root, 'config/team.ts'))).toBe(false)

      // Publish renders placeholders and leaves existing files alone
      const result = publishConfigFiles(root, { names: ['config/team.ts,maps'] })
      expect(result).toEqual({ published: ['config/team.ts'], skipped: ['config/maps.ts'], unknown: [], dryRun: false })
      expect(readFileSync(join(root, 'config/team.ts'), 'utf8')).not.toContain('__APP_NAME__')
      expect(readFileSync(join(root, 'config/team.ts'), 'utf8')).toContain('Acme Store')
      expect(readFileSync(join(root, 'config/maps.ts'), 'utf8')).toContain('mapshq')

      // --force overwrites existing files
      const forced = publishConfigFiles(root, { names: ['maps'], force: true })
      expect(forced.published).toEqual(['config/maps.ts'])
      expect(readFileSync(join(root, 'config/maps.ts'), 'utf8')).toContain('nominatim')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('built @stacksjs/defaults/project/config templates carry no Stacks production ownership', () => {
    const builtConfigDir = join(import.meta.dir, '../../defaults/project/config')
    if (!existsSync(builtConfigDir))
      return
    const built = readdirSync(builtConfigDir).filter(file => file.endsWith('.ts'))
    expect(built).toContain('maps.ts')
    expect(built).toContain('dns.ts')
    expect(built).toContain('team.ts')
    expect(built).not.toContain('changelog.ts')
    expect(readFileSync(join(builtConfigDir, 'cloud.ts'), 'utf8')).not.toContain('Z01455702Q7952O6RCY37')
    expect(readFileSync(join(builtConfigDir, 'app.ts'), 'utf8')).not.toContain('stacks.localhost')
  })
})
