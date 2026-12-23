import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

/**
 * Write entries to one of the project's env files, and only there.
 *
 * A file that already encrypts its values gets these encrypted too; a plain
 * file stays plain, because encrypting one value would start a keypair the
 * rest of the file does not use. Nothing here prints: `setEnv` answers a
 * summary that names the key, and it is dropped rather than shown.
 *
 * An environment's file that does not exist yet is the one exception: it is
 * created encrypted. `.env` is ignored by git and `.env.production` is not, so
 * a new one written plain would be a file of keys waiting to be committed.
 */
export async function writeEnvFileEntries(entries: Record<string, string>, directory: string, name: string): Promise<void> {
  const { envHasCiphertext, setEnv } = await import('@stacksjs/env')
  const file = join(directory, name)
  const exists = existsSync(file)
  const content = exists ? readFileSync(file, 'utf8') : ''
  const deployed = name !== '.env'
  const plain = deployed && !exists ? false : !envHasCiphertext(content)

  for (const [key, value] of Object.entries(entries)) {
    const result = setEnv(key, value, { cwd: directory, plain, ...(deployed ? { file: name } : {}) })
    if (!result.success)
      throw new Error(result.error ?? `could not set ${key}`)
    // The running process reads the new value too, so a later step in the
    // same command does not see the old one. Only from `.env`: another
    // environment's file is not this process's environment.
    if (!deployed)
      process.env[key] = value
  }
}
