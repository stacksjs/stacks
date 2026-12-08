import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The TLS rule (stacksjs/stacks#3616) reaches the app's connection, its read
 * replicas and the maintenance connection, and under a compliance profile in
 * production a `DB_SSL` that turns TLS off is refused before the first query
 * connects. The cases are in fixtures/database-tls-wiring.ts, which runs in
 * its own process, in a directory holding only an app's config (a HIPAA
 * profile and a Postgres server on another host), so no `.env` is read. It
 * never reaches a server: its hosts do not resolve.
 */
test('the database TLS rule reaches every connection the app opens', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-database-tls-'))
  try {
    const bunfig = join(directory, 'bunfig.toml')
    await writeFile(bunfig, '# No application preloads: the fixture configures what it needs.\n')
    await mkdir(join(directory, 'config'))
    await writeFile(join(directory, 'config/compliance.ts'), `export default { profile: 'hipaa' }\n`)
    await writeFile(join(directory, 'config/database.ts'), `export default {
  default: 'postgres',
  connections: { postgres: { name: 'stacks', host: 'db.invalid', port: 1, username: 'stacks', password: 'secret' } },
}
`)
    const child = Bun.spawn([process.execPath, `--config=${bunfig}`, '--no-env-file', join(import.meta.dir, 'fixtures/database-tls-wiring.ts')], {
      cwd: directory,
      env: { ...process.env, APP_ENV: 'production', DB_CONNECTION: 'postgres', DB_HOST: 'db.invalid', DB_PORT: '1', DB_DATABASE: 'stacks', DB_USERNAME: 'stacks', DB_PASSWORD: 'secret', DB_SSL: '' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 40_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('database tls wiring OK')
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)
