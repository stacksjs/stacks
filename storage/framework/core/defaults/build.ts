/**
 * Build @stacksjs/defaults.
 *
 * The canonical scaffold defaults live at `storage/framework/defaults` — the
 * single source of truth. This package is a thin publish wrapper: it copies the
 * complete managed scaffold here so the package can ship it to npm, without
 * duplicating the source in git (the copies are gitignored + regenerated).
 *
 * A package-based app still keeps `storage/framework/defaults` as its managed
 * application scaffold. `buddy update` refreshes that directory from this
 * package, including the AI skills and editor guidance. `project/` carries the
 * root/support files that live outside the defaults tree.
 */
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

const here = import.meta.dir
const defaults = join(here, '../../defaults')

/**
 * The VS Code extension's development tree, which apps never need.
 *
 * `ide/vscode` is where the Stacks extension is built and tested; it ships to
 * the Marketplace on its own. An app only uses its `.vscode` settings and
 * manifest. The sources and tests import `core/*` and `@stacksjs/stx-vscode`,
 * which exist only in this repository, so once `buddy upgrade` copied them
 * into an app its root `bun test` failed nine tests and every deploy gated on
 * it stopped (wildloop, stacks 0.75.62). The sync removes what the package no
 * longer ships, so leaving them out here also cleans up apps that have them.
 */
const EXTENSION_DEVELOPMENT_PATHS = ['src', 'tests', 'scripts', 'dist', 'node_modules', 'build.ts', 'tsconfig.json']
  .map(path => join(defaults, 'ide/vscode', path))

function shipsToApps(source: string): boolean {
  if (basename(source) === '.DS_Store' || basename(source).startsWith('._')) return false
  return !EXTENSION_DEVELOPMENT_PATHS.some(path => source === path || source.startsWith(`${path}/`))
}

for (const entry of await readdir(defaults)) {
  const source = join(defaults, entry)
  if (!shipsToApps(source)) continue
  const dest = join(here, entry)
  await rm(dest, { recursive: true, force: true })
  await cp(source, dest, { recursive: true, filter: shipsToApps })
  // eslint-disable-next-line no-console
  console.log(`@stacksjs/defaults: copied ${entry} from ${source}`)
}

const projectFiles: Array<{ source: string, destination: string }> = [
  { source: join(here, '../../../../buddy'), destination: join(here, 'project/buddy') },
  { source: join(here, '../../../../bootstrap'), destination: join(here, 'project/bootstrap') },
  { source: join(here, '../../tsconfig.package-app.json'), destination: join(here, 'project/storage/framework/tsconfig.app.json') },
  { source: join(here, '../../tsconfig.base.json'), destination: join(here, 'project/storage/framework/tsconfig.base.json') },
  { source: join(here, '../../server/tsconfig.docker.json'), destination: join(here, 'project/storage/framework/server/tsconfig.docker.json') },
  // `buddy new` leaves out disabled features' migrations; `<feature>:install` copies them from here.
  { source: join(here, '../../../../database/migrations'), destination: join(here, 'project/database/migrations') },
]

await rm(join(here, 'project'), { recursive: true, force: true })
for (const file of projectFiles) {
  await cp(file.source, file.destination, { recursive: true })
  // eslint-disable-next-line no-console
  console.log(`@stacksjs/defaults: copied project support file ${file.source}`)
}

// The Bun version the framework is built and tested on (the repository's
// `engines.bun`), for `buddy upgrade` to raise an app's CI and container pins
// to (alignBunPins in actions/src/upgrade/package-project.ts).
const rootManifest = JSON.parse(await readFile(join(here, '../../../../package.json'), 'utf8'))
if (typeof rootManifest.engines?.bun === 'string') {
  await writeFile(join(here, 'project/bun-version'), `${rootManifest.engines.bun}\n`)
  // eslint-disable-next-line no-console
  console.log(`@stacksjs/defaults: Bun ${rootManifest.engines.bun}`)
}

// The framework's type declarations, which `buddy upgrade` keeps current in a
// package app (see FRAMEWORK_TYPES_SUPPORT_DIRECTORY in
// actions/src/upgrade/package-project.ts). The two the runtime generates per
// app stay out of the package.
const generatedTypes = new Set(['server-auto-imports.d.ts', 'browser-auto-imports.d.ts'])
await cp(join(here, '../../types'), join(here, 'project/storage/framework/types'), {
  recursive: true,
  filter: source => !generatedTypes.has(source.split('/').pop() ?? ''),
})
// eslint-disable-next-line no-console
console.log('@stacksjs/defaults: copied the framework type declarations')

// App-safe config templates for `buddy config:publish`: start from the
// framework's `config/*.ts` and overlay `defaults/scaffold/config/*.ts` so
// none of Stacks's own production settings ever ship into an app.
const excludedConfigs = new Set(['changelog.ts'])
const configDest = join(here, 'project/config')
await cp(join(here, '../../../../config'), configDest, {
  recursive: true,
  filter: (source) => {
    const name = basename(source)
    if (name === 'config') return true
    return name.endsWith('.ts') && !excludedConfigs.has(name)
  },
})
await cp(join(defaults, 'scaffold/config'), configDest, {
  recursive: true,
  filter: (source) => {
    const name = basename(source)
    if (name === 'config') return true
    return name.endsWith('.ts') && !excludedConfigs.has(name)
  },
})
// eslint-disable-next-line no-console
console.log('@stacksjs/defaults: copied app-safe config templates for config:publish')
