import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { envFileForEnvironment } from './dns-credentials'

export interface DeploymentEnvironmentSource {
  /** The project whose file is read. */
  projectRoot: string
  /** A file other than `.env.<environment>`: a preview reads `.env.preview`. */
  file?: string
}

/**
 * Put the target environment's file into `process.env`, decrypted, over
 * whatever was there. Returns whether the file exists.
 *
 * Every command that acts on a deployed environment goes through this: the
 * deploy, its dry run, a preview, and a rollback. The provider credentials
 * and the deploy SSH key live in that file when the environment's private key
 * is the project's only secret, and a command that skips the file cannot
 * authenticate. The rollback after a failed deploy did skip it, which left
 * the half the deploy had switched live.
 *
 * `.env.keys` supplies the private key on a developer machine and
 * `DOTENV_PRIVATE_KEY_<ENVIRONMENT>` supplies it in CI. An encrypted value
 * neither can read is skipped with a warning from the env layer, never passed
 * on as ciphertext.
 *
 * An AWS session token belongs to the access key it was issued with. When
 * the file brings an access key of its own and no token, a token left in the
 * shell (temporary credentials from SSO or an assumed role) would be sent
 * with the file's key, and AWS refuses the pair. So it does not outlive the
 * key it came with.
 */
export async function loadDeploymentEnvironment(environment: string, source: DeploymentEnvironmentSource): Promise<boolean> {
  const file = source.file ?? envFileForEnvironment(environment, source.projectRoot)
  if (!existsSync(join(source.projectRoot, file)))
    return false

  const before = { accessKeyId: process.env.AWS_ACCESS_KEY_ID, sessionToken: process.env.AWS_SESSION_TOKEN }
  const { loadEnv } = await import('@stacksjs/env')
  // The key is named after the file, which may be spelled the other way.
  loadEnv({ path: file, env: source.file ? environment : file.slice('.env.'.length), keysFile: '.env.keys', overload: true, quiet: true, cwd: source.projectRoot })
  if (before.sessionToken && process.env.AWS_SESSION_TOKEN === before.sessionToken && process.env.AWS_ACCESS_KEY_ID !== before.accessKeyId)
    delete process.env.AWS_SESSION_TOKEN
  return true
}
