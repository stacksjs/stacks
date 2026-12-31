import { existsSync, globSync, lstatSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { atomicWrite, command, CommandError, requirePrivateDirectory, sqliteSnapshot, withScratch } from '../../storage/framework/core/cloud/src/host-backup/io'
import { ResticArchive } from '../../storage/framework/core/cloud/src/host-backup/restic'
import { resticDirectory } from './inventory'

const mailCommand = { discardOutput: true, timeoutMs: 0 }

export function mailBackupPaths(): { mail: string, backups: string } {
  const mail = process.env.MAIL_DIR ?? process.env.MAIL_ROOT ?? '/opt/mail'
  const backups = process.env.BACKUP_DIR ?? join(mail, 'backups')
  if ([mail, backups].some(path => !isAbsolute(path) || resolve(path) === '/'))
    throw new Error('Mail directories must be absolute non-root paths')

  return { mail, backups }
}

/**
 * Production keeps each of these on the mail volume and links to it, so the
 * link has to be followed: archiving the link itself is a backup without mail.
 * Mail daemons can write here, and following their links as root could copy any
 * file on the host into the archive. So a link counts only at the top, and only
 * if the backup's own user made it or it leads to something its maker already
 * owns, which is the rule Linux applies to links in shared directories.
 */
export function archiveSource(mail: string, name: string): string[] {
  const path = join(mail, name)
  const link = lstatSync(path)
  if (!link.isSymbolicLink())
    return ['-C', mail, name]

  const target = realpathSync(path)
  if (!trustedLink(link.uid, statSync(target).uid) || basename(target) !== name)
    throw new Error(`Refusing to follow ${path}: it must lead to a path named ${name} that the link's owner also owns`)

  return ['-C', dirname(target), name]
}

export function trustedLink(linkOwner: number, targetOwner: number, self = process.geteuid?.()): boolean {
  return linkOwner === self || linkOwner === targetOwner
}

const movedDuringArchive = /file changed as we read it|File removed before we read it|Cannot stat: No such file/

/**
 * Reading a message renames it, and GNU tar reports a file that moved while
 * it was reading as a failure. The next try starts from the new names, and a
 * mailbox is read in seconds, so waiting a day for it loses a backup for
 * nothing. Any other failure is final.
 */
export async function archiveMail(args: string[], attempts = 5, pauseMs = 2000): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await command(args, mailCommand)
      return
    }
    catch (error) {
      if (attempt >= attempts || !(error instanceof CommandError) || !movedDuringArchive.test(error.stderr))
        throw error

      console.log(`Mail moved while it was being archived, trying again (${attempt} of ${attempts - 1})`)
      await Bun.sleep(pauseMs)
    }
  }
}

function localArchives(backupDir: string): string[] {
  return globSync('mail-backup-*.tgz', { cwd: backupDir }).map(name => join(backupDir, name))
    .filter(path => statSync(path).isFile()).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
}

export async function createMailBackup(): Promise<void> {
  const { mail, backups } = mailBackupPaths()
  const retention = process.env.RETAIN_DAYS ?? '7'
  if (!/^[1-9][0-9]*$/.test(retention) || !Number.isSafeInteger(Number(retention)))
    throw new Error('RETAIN_DAYS must be a positive integer')

  mkdirSync(backups, { recursive: true, mode: 0o700 })
  const resolved = realpathSync(backups)
  if ([resolved, realpathSync(mail)].includes('/'))
    throw new Error('Mail directories must resolve to non-root paths')

  requirePrivateDirectory(resolved)
  const now = new Date().toISOString()
  const timestamp = `${now.slice(0, 10).replaceAll('-', '')}-${now.slice(11, 19).replaceAll(':', '')}`
  const output = join(backups, `mail-backup-${timestamp}.tgz`)
  const envFile = process.env.MAIL_ENV_FILE ?? '/etc/mail/mail.env'
  await withScratch(join(backups, '.mail-backup-'), async (scratch) => {
    const snapshots: string[] = []

    for (const name of ['smtp.db', 'caldav.db']) {
      const path = join(mail, name)

      if (existsSync(path)) {
        await sqliteSnapshot(path, join(scratch, name))
        snapshots.push(name)
      }
    }

    const files = ['mail', 'dkim', 'forwards.json', 'forwards.sieve', 'cert-backups'].filter(name => existsSync(join(mail, name)))
    const partial = join(scratch, 'mail.tgz')
    // Never --dereference: see archiveSource. GNU tar refuses a -C that no name follows.
    await archiveMail(['tar', '-czf', partial, ...files.flatMap(name => archiveSource(mail, name)), ...(snapshots.length ? ['-C', scratch, ...snapshots] : [])])
    await command(['tar', '-tzf', partial], mailCommand)
    const envArchive = join(scratch, 'env.tar')

    if (existsSync(envFile)) {
      await command(['tar', '-cf', envArchive, '-C', dirname(envFile), basename(envFile)], mailCommand)
      await command(['tar', '-tf', envArchive], mailCommand)
      renameSync(envArchive, output.replace(/\.tgz$/, '.env.tar'))
    }

    renameSync(partial, output)
  })

  if (process.env.MAIL_BACKUP_PRESERVE !== '1') {
    const cutoff = Date.now() - (Number(retention) + 1) * 86_400_000

    for (const name of globSync('mail-backup-*', { cwd: backups })) {
      const path = join(backups, name)
      const stat = lstatSync(path)
      if (/^mail-backup-.*(?:\.tgz|\.env\.tar)$/.test(name) && stat.isFile() && stat.mtimeMs < cutoff)
        unlinkSync(path)
    }
  }

  console.log(`Backup written: ${output}`)
}

export async function uploadMailBackup(runLocalBackup: () => Promise<void>): Promise<void> {
  await command(['mountpoint', '-q', '/var/lib/mail-storage'])
  const { backups } = mailBackupPaths()
  const directory = process.env.MAIL_RESTIC_CONFIG_DIR ?? resticDirectory
  const statusFile = process.env.MAIL_RESTIC_STATUS_FILE ?? join(directory, 'last-success')
  const backupScript = process.env.MAIL_BACKUP_SCRIPT
  if (backupScript)
    await command([backupScript], mailCommand)
  else
    await runLocalBackup()
  const latest = localArchives(backups)[0]
  if (!latest)
    throw new Error('No local mail archive was produced')

  await command(['tar', '-tzf', latest], mailCommand)
  const envArchive = latest.replace(/\.tgz$/, '.env.tar')
  const sources = existsSync(envArchive) ? [latest, envArchive] : [latest]
  const failures: string[] = []

  for (const provider of ['aws', 'hetzner']) {
    const config = provider === 'aws' ? process.env.MAIL_RESTIC_ENV ?? join(directory, 'restic.env') : join(directory, 'hetzner.env')
    const status = provider === 'aws' ? statusFile : `${statusFile}-hetzner`

    try {
      const archive = new ResticArchive(config, provider, true)
      const host = (await command(['hostname', '-f']).catch(() => command(['hostname']))).trim()
      await archive.run('backup', '--host', host, '--tag', 'mail', '--tag', 'production', '--', ...sources)
      await archive.run('check')
      if (process.env.MAIL_BACKUP_PRESERVE !== '1')
        await archive.run('forget', '--tag', 'mail', '--group-by', 'tags', '--keep-daily', '7', '--keep-weekly', '5', '--keep-monthly', '12', '--prune')
      mkdirSync(dirname(status), { recursive: true, mode: 0o700 })
      atomicWrite(status, `timestamp=${Math.floor(Date.now() / 1000)}\narchive=${basename(latest)}\nrepository=${archive.repository}\n`)
      console.log(`${provider}: uploaded and checked ${basename(latest)}`)
    }
    catch (error) {
      console.error(`${provider}: mail backup failed`, error instanceof Error ? error.message : '')
      failures.push(provider)
    }
  }

  if (failures.length)
    throw new Error(`Mail backup failed on ${failures.join(', ')}. Local recovery archives are retained.`)
}
