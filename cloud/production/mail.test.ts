import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { command, withScratch } from '../../storage/framework/core/cloud/src/host-backup/io'
import { archiveMail, archiveSource, trustedLink } from './mail'

test.skipIf(!Bun.which('sqlite3') || !Bun.which('tar'))('mail backup preserves aged archives and archives current mail and SQLite together', async () => {
  await withScratch(join(tmpdir(), 'mail-archive-'), async (root) => {
    const mail = join(root, 'mail-root')
    const backups = join(root, 'persistent-backups')
    mkdirSync(join(mail, 'mail'), { recursive: true })
    mkdirSync(backups, { mode: 0o700 })
    symlinkSync(backups, join(mail, 'backups'))
    writeFileSync(join(mail, 'mail/message'), 'preserved message')
    using db = new Database(join(mail, 'smtp.db'))
    db.run('PRAGMA journal_mode = WAL')
    db.run('CREATE TABLE messages (body TEXT)')
    db.run("INSERT INTO messages VALUES ('preserved row')")
    const previous = join(backups, 'mail-backup-20000101-000000.tgz')
    writeFileSync(previous, 'original archive')
    utimesSync(previous, 1, 1)

    await command([process.execPath, '-e', `import { createMailBackup } from ${JSON.stringify(join(import.meta.dir, 'mail.ts'))}; await createMailBackup()`], {
      env: { PATH: process.env.PATH, MAIL_ROOT: mail, MAIL_ENV_FILE: join(root, 'missing.env'), MAIL_BACKUP_PRESERVE: '1' },
    })
    expect(readFileSync(previous, 'utf8')).toBe('original archive')
    const [archive] = readdirSync(backups).filter(name => name.endsWith('.tgz') && !previous.endsWith(name))
    expect(archive).toBeDefined()
    const file = join(backups, archive!)
    expect(await command(['tar', '-xOzf', file, 'mail/message'])).toBe('preserved message')
    const restored = join(root, 'smtp.db')
    await command(['tar', '-xOzf', file, 'smtp.db'], { output: restored })
    using recovered = new Database(restored, { readonly: true })
    expect(recovered.query('SELECT body FROM messages').get()).toEqual({ body: 'preserved row' })
  })
})

test.skipIf(!Bun.which('sqlite3') || !Bun.which('tar'))('mail kept on another volume is archived, and links inside it are not followed', async () => {
  await withScratch(join(tmpdir(), 'mail-volume-'), async (root) => {
    const mail = join(root, 'mail-root')
    const volume = join(root, 'volume')
    const backups = join(root, 'backups')
    mkdirSync(join(volume, 'mail/user/new'), { recursive: true })
    mkdirSync(mail)
    mkdirSync(backups, { mode: 0o700 })
    writeFileSync(join(volume, 'mail/user/new/1.eml'), 'kept message')
    writeFileSync(join(volume, 'forwards.json'), '{}')
    writeFileSync(join(root, 'private'), 'not mail')
    symlinkSync(join(root, 'private'), join(volume, 'mail/user/new/2.eml'))
    for (const name of ['mail', 'forwards.json'])
      symlinkSync(join(volume, name), join(mail, name))

    await command([process.execPath, '-e', `import { createMailBackup } from ${JSON.stringify(join(import.meta.dir, 'mail.ts'))}; await createMailBackup()`], {
      env: { PATH: process.env.PATH, MAIL_ROOT: mail, BACKUP_DIR: backups, MAIL_ENV_FILE: join(root, 'missing.env') },
    })
    const [archive] = readdirSync(backups).filter(name => name.endsWith('.tgz'))
    const file = join(backups, archive!)
    expect(await command(['tar', '-xOzf', file, 'mail/user/new/1.eml'])).toBe('kept message')
    expect(await command(['tar', '-xOzf', file, 'forwards.json'])).toBe('{}')
    expect(await command(['tar', '-xOzf', file, 'mail/user/new/2.eml'])).toBe('')
  })
})

test('a mail daemon can link to its own mail but not to files it does not own', () => {
  const root = 0
  const daemon = 990
  expect(trustedLink(daemon, daemon, root)).toBe(true)
  expect(trustedLink(root, daemon, root)).toBe(true)
  expect(trustedLink(daemon, root, root)).toBe(false)
  expect(trustedLink(daemon, 1000, root)).toBe(false)
})

test('a mail link to a differently named path is refused', async () => {
  await withScratch(join(tmpdir(), 'mail-link-'), async (root) => {
    mkdirSync(join(root, 'elsewhere'))
    symlinkSync(join(root, 'elsewhere'), join(root, 'mail'))
    expect(() => archiveSource(root, 'mail')).toThrow('Refusing to follow')
  })
})

test('mail that moves while it is archived is archived again, and other failures are final', async () => {
  await withScratch(join(tmpdir(), 'mail-moving-'), async (root) => {
    const fakeTar = join(root, 'tar')
    const tries = join(root, 'tries')
    writeFileSync(fakeTar, `#!/bin/sh
echo x >> "${tries}"
[ "$(wc -l < "${tries}")" -ge 3 ] && exit 0
echo "$1" >&2
exit 1
`)
    chmodSync(fakeTar, 0o755)
    await archiveMail([fakeTar, 'tar: mail/user/new/1.eml: File removed before we read it'], 5, 1)
    expect(readFileSync(tries, 'utf8')).toBe('x\nx\nx\n')

    writeFileSync(tries, '')
    await expect(archiveMail([fakeTar, 'tar: mail/user/new/1.eml: file changed as we read it'], 2, 1)).rejects.toThrow('file changed as we read it')

    writeFileSync(tries, '')
    await expect(archiveMail([fakeTar, 'tar: No space left on device'], 5, 1)).rejects.toThrow('No space left on device')
    expect(readFileSync(tries, 'utf8')).toBe('x\n')
  })
})
