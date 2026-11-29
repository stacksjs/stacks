import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'

const checkout = resolve(import.meta.dir, '../../../../..')
const project = mkdtempSync(join(tmpdir(), 'stacks-dashboard-locale-'))
const entry = join(checkout, 'storage/framework/core/actions/src/serve/dashboard.ts')
let server: ReturnType<typeof Bun.spawn> | undefined
let origin: string

beforeAll(async () => {
  mkdirSync(join(project, 'config'), { recursive: true })
  mkdirSync(join(project, 'resources/views/dashboard'), { recursive: true })
  mkdirSync(join(project, 'storage/framework'), { recursive: true })
  mkdirSync(join(project, 'locales'), { recursive: true })
  symlinkSync(join(checkout, 'node_modules'), join(project, 'node_modules'))
  symlinkSync(join(checkout, 'storage/framework/defaults'), join(project, 'storage/framework/defaults'))
  writeFileSync(join(project, 'package.json'), '{"name":"dashboard-locale-test","private":true}')
  writeFileSync(join(project, 'config/app.ts'), "export default { locale: 'en', fallbackLocale: 'en' }")
  writeFileSync(join(project, 'config/dashboard.ts'), "export default { i18n: { locales: ['en', 'de', 'nl'], defaultLocale: 'en' } }")
  for (const [locale, title] of Object.entries({ en: 'Balances', de: 'Salden', nl: 'Saldi' }))
    writeFileSync(join(project, 'locales', `${locale}.yml`), `dashboard:\n  balances: ${title}\n`)

  writeFileSync(join(project, 'resources/views/dashboard/login.stx'), `
<script server>
import { scopedRequestSnapshot } from '@stacksjs/config'
import { t } from '@stacksjs/i18n'
export const selectedLocale = scopedRequestSnapshot()?.locale || 'en'
export const translatedBalances = t('dashboard.balances', {}, selectedLocale)
defineClientPayload({ selectedLocale, translatedBalances })
</script>
<main>
  <h1>{{ translatedBalances }}</h1>
  <span id="locale" data-language="{{ selectedLocale }}"></span>
  <button type="button" @click="showBalance">Show balance</button>
  <span>{{ preview }}</span>
</main>
<script client>
let preview = state('')
function showBalance() {
  preview = translatedBalances
}
</script>
`.trim())

  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = reservation.port!
  reservation.stop(true)
  origin = `http://127.0.0.1:${port}`
  const log = join(project, 'dashboard.log')
  server = Bun.spawn([process.execPath, '--tsconfig-override', join(checkout, 'tsconfig.json'), entry], {
    cwd: project,
    env: { PATH: process.env.PATH, APP_ENV: 'production', NODE_ENV: 'production', PORT_DASHBOARD: String(port), STACKS_DEFAULT_ROUTES: 'auth,dashboard' },
    stderr: Bun.file(log),
    stdout: Bun.file(log),
  })
  for (let attempt = 0; attempt < 110; attempt++) {
    if (await fetch(`${origin}/login`, { method: 'HEAD' }).then(response => response.ok, () => false))
      return
    if (server.exitCode !== null)
      break
    await Bun.sleep(100)
  }
  throw new Error(await Bun.file(log).text())
}, 20_000)

afterAll(async () => {
  server?.kill()
  await server?.exited
  rmSync(project, { recursive: true, force: true })
})

test('renders each browser preference in its own dashboard page and client payload', async () => {
  const preferences = [
    { accept: 'de-DE,de;q=0.9,en;q=0.5', locale: 'de', title: 'Salden' },
    { accept: 'fr;q=1,de;q=0.4,nl;q=0.9', locale: 'nl', title: 'Saldi' },
    { accept: 'de;q=0,en;q=0.5,nl;q=0.4', locale: 'en', title: 'Balances' },
    { accept: 'fr-FR', locale: 'en', title: 'Balances' },
  ]
  await Promise.all([...preferences, ...preferences].map(async ({ accept, locale, title }) => {
    const response = await fetch(`${origin}/login`, { headers: { 'Accept-Language': accept } })
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain(`<h1>${title}</h1>`)
    expect(html).toContain(`data-language="${locale}"`)
    expect(html).toMatch(new RegExp(`translatedBalances\\s*=\\s*"${title}"`))
    expect(response.headers.get('content-language')).toBe(locale)
  }))
}, 20_000)

test('persists a chosen locale and preserves dashboard access checks', async () => {
  const changed = await fetch(`${origin}/login?locale=nl&section=balances`, {
    headers: { 'Accept-Language': 'de' },
    redirect: 'manual',
  })
  expect(changed.status).toBe(303)
  expect(changed.headers.get('location')).toBe('/login?section=balances')
  const cookie = changed.headers.get('set-cookie')!.split(';', 1)[0]!
  const next = await fetch(`${origin}/login?section=balances`, { headers: { 'Accept-Language': 'de', cookie } })
  expect(await next.text()).toContain('<h1>Saldi</h1>')

  const guarded = await fetch(`${origin}/marketplace?locale=de`, { redirect: 'manual', headers: { cookie } })
  expect(guarded.status).toBe(302)
  expect(guarded.headers.get('location')).toBe('/login?next=%2Fmarketplace%3Flocale%3Dde')
  expect(guarded.headers.get('set-cookie') ?? '').not.toContain('stacks_dashboard_locale=de')
}, 10_000)
