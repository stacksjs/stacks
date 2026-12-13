/**
 * Keep sign-in working in a `--minimal` app.
 *
 * The `auth` default route bundle (login, register, tokens, 2FA, passkeys) is
 * gated on the `dashboard` feature unless the app names its bundles, and
 * `--minimal` turns the dashboard off. Without this, a minimal app boots with
 * no `/login` and no `/register`, and every authenticated route answers 401 to
 * everyone with no hint why. Naming `auth` mounts it without the dashboard
 * surface, which is what a minimal app that has users wants.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const COMMENT = '# Mount the login/register/token routes without the admin dashboard.'

/** Returns the env files that were changed. An app that already names its bundles is left alone. */
export function ensureAuthRoutesEnv(root: string): string[] {
  const changed: string[] = []

  for (const name of ['.env.example', '.env']) {
    const file = join(root, name)

    if (!existsSync(file))
      continue

    const contents = readFileSync(file, 'utf8')

    if (/^\s*STACKS_DEFAULT_ROUTES\s*=/m.test(contents))
      continue

    writeFileSync(file, `${contents.replace(/\n*$/, '\n')}\n${COMMENT}\nSTACKS_DEFAULT_ROUTES=auth\n`)
    changed.push(name)
  }

  return changed
}

const SEARCH_COMMENT = '# Zero-dependency SQL search driver for minimal apps (switch to meilisearch/typesense/algolia when ready).'

/**
 * Default `--minimal` apps to the zero-dependency `database` search driver so
 * `User.create()`, `buddy user:add`, and `.search()` work cleanly out of the
 * box without requiring a local Meilisearch daemon on port 7700.
 */
export function ensureMinimalSearchDriverEnv(root: string): string[] {
  const changed: string[] = []

  for (const name of ['.env.example', '.env']) {
    const file = join(root, name)

    if (!existsSync(file))
      continue

    const contents = readFileSync(file, 'utf8')

    if (/^\s*SEARCH_ENGINE_DRIVER\s*=\s*meilisearch\s*$/im.test(contents)) {
      const updated = contents.replace(/^(\s*SEARCH_ENGINE_DRIVER\s*=\s*)meilisearch(\s*)$/im, '$1database$2')
      writeFileSync(file, updated)
      changed.push(name)
      continue
    }

    if (/^\s*SEARCH_ENGINE_DRIVER\s*=/m.test(contents))
      continue

    writeFileSync(file, `${contents.replace(/\n*$/, '\n')}\n${SEARCH_COMMENT}\nSEARCH_ENGINE_DRIVER=database\n`)
    changed.push(name)
  }

  return changed
}
